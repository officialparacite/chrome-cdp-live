#!/usr/bin/env node
/**
 * chrome-cdp-live-daemon: Persistent Chrome DevTools Protocol WebSocket
 * multiplexer with zero-video, zero-audio event-driven per-tab watchers,
 * bounded console/network/nav ring buffers, snapshot cache, preemption routing,
 * and NDJSON pub/sub streaming.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { OVERLAY_BOOTSTRAP_SCRIPT } from './chrome-cdp-live-overlay.mjs';

const SOCK_PATH = process.env.CHROME_CDP_LIVE_SOCKET || process.env.CHROME_CDP_SOCKET || path.join(os.homedir(), '.local/state/chrome-cdp-live/daemon.sock');
const DEFAULT_CONNECT_TIMEOUT = 30000;
const MAX_CONSOLE_BUF = 200;
const MAX_NETWORK_BUF = 1000;
const MAX_NAV_BUF = 50;
const MAX_WS_BUF = 200;
const MAX_WS_PAYLOAD = 65536;
const MAX_ORPHAN_EXTRA = 250;
const MAX_BODY_CACHE_ENTRY_BYTES = 1024 * 1024;
const MAX_BODY_CACHE_TOTAL_BYTES = 25 * 1024 * 1024;
const EAGER_BODY_TYPES = new Set(['xhr', 'fetch', 'document', 'other', 'eventsource']);
const ATTACHABLE_CHILD_TYPES = new Set(['iframe', 'worker', 'shared_worker', 'service_worker']);
const INFLIGHT_STALE_MS = 30000;

let upstreamWs = null;
let upstreamUrl = null;
let connectPromise = null;
let daemonNextId = 1;

const clients = new Set();
const pending = new Map(); // upstreamId -> { client, clientId, method, sessionId } | { internal: true, resolve, reject, timer, method, sessionId }
const sessionOwners = new Map(); // sessionId -> client
const watchedTabs = new Map(); // targetId -> WatcherState
const watcherSessions = new Map(); // sessionId -> WatcherState
const snapshotCache = new Map(); // targetId -> { url, title, total, items }

function resolveWsUrl() {
  if (process.env.CHROME_CDP_URL) {
    return process.env.CHROME_CDP_URL.trim();
  }
  const home = os.homedir();
  const candidates = [];
  if (process.env.CHROME_USER_DATA_DIR) {
    candidates.push(path.join(process.env.CHROME_USER_DATA_DIR, 'DevToolsActivePort'));
  }
  candidates.push(
    path.join(home, '.config/google-chrome/DevToolsActivePort'),
    path.join(home, '.config/chromium/DevToolsActivePort'),
    path.join(home, '.config/google-chrome-beta/DevToolsActivePort'),
    path.join(home, '.config/BraveSoftware/Brave-Browser/DevToolsActivePort'),
  );

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length >= 2) {
      const [port, wsPath] = lines;
      return `ws://127.0.0.1:${port}${wsPath}`;
    }
  }

  throw new Error(
    'No DevToolsActivePort file found. Enable remote debugging in Chrome at ' +
    'chrome://inspect/#remote-debugging. Checked:\n  - ' + candidates.join('\n  - ')
  );
}

function sendLine(client, obj) {
  const sock = client && client.socket;
  if (!sock || sock.destroyed || !sock.writable) return;
  try {
    sock.write(JSON.stringify(obj) + '\n');
  } catch {
    // Client socket went away; cleanup runs in its close handler.
  }
}

function broadcast(watcher, obj) {
  for (const c of watcher.subscribers) {
    sendLine(c, obj);
  }
}

function pushBounded(arr, item, maxLen) {
  arr.push(item);
  if (arr.length > maxLen) {
    arr.splice(0, arr.length - maxLen);
  }
}

function setBoundedMap(map, key, val, maxLen) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxLen) {
    const first = map.keys().next().value;
    map.delete(first);
  }
}

function mergeHeaders(base = {}, extra = {}) {
  const out = {};
  const keyByLower = new Map();
  for (const [k, v] of Object.entries(base || {})) {
    const lk = k.toLowerCase();
    out[k] = v;
    keyByLower.set(lk, k);
  }
  for (const [k, v] of Object.entries(extra || {})) {
    const lk = k.toLowerCase();
    const prevKey = keyByLower.get(lk);
    if (prevKey && prevKey !== k) {
      delete out[prevKey];
    }
    out[k] = v;
    keyByLower.set(lk, k);
  }
  return out;
}

function hasHeaderCI(headers, nameLower) {
  for (const k of Object.keys(headers || {})) {
    if (k.toLowerCase() === nameLower) return true;
  }
  return false;
}

function reqKey(sessionId, requestId) {
  return `${sessionId || ''}:${requestId}`;
}

function summarizeInitiator(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = { type: raw.type || 'other' };
  if (raw.url) out.url = raw.url;
  if (raw.lineNumber !== undefined) out.line = raw.lineNumber;
  if (raw.columnNumber !== undefined) out.col = raw.columnNumber;
  if (raw.stack) {
    const frames = [];
    let st = raw.stack;
    while (st && frames.length < 8) {
      for (const f of st.callFrames || []) {
        frames.push({
          fn: f.functionName || '(anonymous)',
          url: f.url || '',
          line: f.lineNumber,
          col: f.columnNumber,
        });
        if (frames.length >= 8) break;
      }
      st = st.parent;
    }
    if (frames.length) out.stack = frames;
  }
  return out;
}

function cacheResponseBody(watcher, rec, body, base64Encoded) {
  if (typeof body !== 'string') return false;
  const byteLen = Buffer.byteLength(body, 'utf8');
  if (byteLen > MAX_BODY_CACHE_ENTRY_BYTES) return false;
  const prev = watcher.bodyCache.get(rec.seq);
  if (prev) {
    watcher.bodyCacheBytes = Math.max(0, watcher.bodyCacheBytes - prev.byteLen);
    watcher.bodyCache.delete(rec.seq);
  }
  while (watcher.bodyCacheBytes + byteLen > MAX_BODY_CACHE_TOTAL_BYTES && watcher.bodyCache.size > 0) {
    const oldestKey = watcher.bodyCache.keys().next().value;
    const oldestVal = watcher.bodyCache.get(oldestKey);
    watcher.bodyCache.delete(oldestKey);
    if (oldestVal) {
      watcher.bodyCacheBytes = Math.max(0, watcher.bodyCacheBytes - oldestVal.byteLen);
    }
    const oldRec = watcher.networkBuf.find((r) => r.seq === oldestKey);
    if (oldRec) oldRec.bodyCached = false;
  }
  watcher.bodyCache.set(rec.seq, { body, base64Encoded: Boolean(base64Encoded), byteLen });
  watcher.bodyCacheBytes += byteLen;
  rec.bodyCached = true;
  return true;
}

function pushNetworkRec(watcher, rec) {
  watcher.networkBuf.push(rec);
  if (watcher.networkBuf.length > MAX_NETWORK_BUF) {
    const evicted = watcher.networkBuf.splice(0, watcher.networkBuf.length - MAX_NETWORK_BUF);
    for (const oldRec of evicted) {
      const cached = watcher.bodyCache.get(oldRec.seq);
      if (cached) {
        watcher.bodyCacheBytes = Math.max(0, watcher.bodyCacheBytes - cached.byteLen);
        watcher.bodyCache.delete(oldRec.seq);
      }
      oldRec.bodyCached = false;
    }
  }
}

function summarizeNetworkRec(rec, includeFull = false) {
  const reqHeaders = mergeHeaders(rec.requestHeaders, rec.extraRequestHeaders);
  const resHeaders = mergeHeaders(rec.responseHeaders, rec.extraResponseHeaders);
  const base = {
    seq: rec.seq,
    ts: rec.ts,
    doneTs: rec.doneTs,
    id: rec.id,
    method: rec.method,
    url: rec.url,
    resourceType: rec.resourceType || '',
    targetType: rec.targetType || 'page',
    status: rec.status,
    mime: rec.mime,
    size: rec.size,
    error: rec.error,
    redirectedFrom: rec.redirectedFrom || null,
    hasCookie: hasHeaderCI(reqHeaders, 'cookie'),
    hasAuth: hasHeaderCI(reqHeaders, 'authorization'),
    hasPostData: Boolean(rec.postData || rec.hasPostData),
    hasSetCookie: hasHeaderCI(resHeaders, 'set-cookie'),
    bodyCached: Boolean(rec.bodyCached),
  };
  if (includeFull) {
    base.requestHeaders = reqHeaders;
    base.postData = rec.postData;
    base.responseHeaders = resHeaders;
    base.associatedCookies = rec.associatedCookies || [];
    base.blockedCookies = rec.blockedCookies || [];
    base.initiator = rec.initiator || null;
    base.targetUrl = rec.targetUrl || '';
  }
  return base;
}

function pruneInflight(watcher, now = Date.now()) {
  for (const [reqId, ts] of watcher.inflight) {
    if (now - ts > INFLIGHT_STALE_MS) {
      watcher.inflight.delete(reqId);
    }
  }
}

function formatConsoleArgs(args) {
  return (args || []).map((a) => {
    if (a.value !== undefined) {
      return typeof a.value === 'string' ? a.value : JSON.stringify(a.value);
    }
    return a.description || a.type || '';
  }).join(' ');
}

function rejectAllPending(message) {
  for (const [, entry] of pending) {
    if (entry.internal) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    } else if (entry.client && entry.clientId !== undefined) {
      sendLine(entry.client, { id: entry.clientId, error: { code: -32000, message } });
    }
  }
  pending.clear();
}

function detachChildSession(watcher, childSid) {
  watcher.childSessions.delete(childSid);
  if (watcherSessions.get(childSid) === watcher) {
    watcherSessions.delete(childSid);
  }
  const prefix = `${childSid}:`;
  for (const key of watcher.inflight.keys()) {
    if (key.startsWith(prefix)) watcher.inflight.delete(key);
  }
}

function teardownWatcher(targetId, reason = 'detached') {
  const watcher = watchedTabs.get(targetId);
  if (!watcher) return false;
  watchedTabs.delete(targetId);
  watcherSessions.delete(watcher.sessionId);
  for (const childSid of watcher.childSessions.keys()) {
    if (watcherSessions.get(childSid) === watcher) {
      watcherSessions.delete(childSid);
    }
  }
  watcher.childSessions.clear();
  watcher.bodyCache.clear();
  watcher.bodyCacheBytes = 0;
  broadcast(watcher, { __event: reason, targetId, ts: Date.now() });
  watcher.subscribers.clear();
  return true;
}

function resetUpstream(reason) {
  const ws = upstreamWs;
  upstreamWs = null;
  upstreamUrl = null;
  for (const client of clients) client.sessions.clear();
  sessionOwners.clear();
  for (const targetId of [...watchedTabs.keys()]) {
    teardownWatcher(targetId, 'detached');
  }
  rejectAllPending(reason || 'Upstream Chrome WebSocket closed');
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    try { ws.close(); } catch {}
  }
}

function daemonSend(method, params = {}, sessionId = undefined, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!upstreamWs || upstreamWs.readyState !== WebSocket.OPEN) {
      reject(new Error('Upstream Chrome WebSocket is not connected'));
      return;
    }
    const uid = daemonNextId++;
    const timer = setTimeout(() => {
      pending.delete(uid);
      reject(new Error(`Daemon CDP command timed out after ${timeoutMs}ms: ${method}`));
    }, timeoutMs);
    pending.set(uid, { internal: true, resolve, reject, timer, method, sessionId });
    const payload = { id: uid, method, params };
    if (sessionId) payload.sessionId = sessionId;
    try {
      upstreamWs.send(JSON.stringify(payload));
    } catch (err) {
      clearTimeout(timer);
      pending.delete(uid);
      reject(err);
    }
  });
}

function handleWatcherEvent(watcher, method, params, sourceSessionId) {
  const now = Date.now();
  const sid = sourceSessionId || watcher.sessionId;
  const childInfo = sid !== watcher.sessionId ? watcher.childSessions.get(sid) : null;
  switch (method) {
    case 'Target.attachedToTarget': {
      if (!watcher.framesEnabled) break;
      const childSid = params.sessionId;
      const info = params.targetInfo || {};
      if (childSid && ATTACHABLE_CHILD_TYPES.has(info.type)) {
        watcher.childSessions.set(childSid, {
          sessionId: childSid,
          targetId: info.targetId || '',
          type: info.type,
          url: info.url || '',
        });
        watcherSessions.set(childSid, watcher);
        daemonSend('Network.enable', {}, childSid, 5000).catch(() => {});
        daemonSend('Runtime.enable', {}, childSid, 5000).catch(() => {});
        if (info.type === 'iframe') {
          daemonSend('Target.setAutoAttach', {
            autoAttach: true,
            waitForDebuggerOnStart: false,
            flatten: true,
          }, childSid, 5000).catch(() => {});
        }
      }
      break;
    }
    case 'Target.detachedFromTarget': {
      const childSid = params.sessionId;
      if (childSid && childSid !== watcher.sessionId) {
        detachChildSession(watcher, childSid);
      }
      break;
    }
    case 'Runtime.consoleAPICalled': {
      const entry = {
        ts: now,
        type: params.type || 'log',
        text: formatConsoleArgs(params.args),
      };
      pushBounded(watcher.consoleBuf, entry, MAX_CONSOLE_BUF);
      broadcast(watcher, { __event: 'console', targetId: watcher.targetId, entry });
      break;
    }
    case 'Runtime.exceptionThrown': {
      const ex = params.exceptionDetails || {};
      const text = ex.exception?.description || ex.text || 'uncaught exception';
      const entry = { ts: now, type: 'exception', text };
      pushBounded(watcher.consoleBuf, entry, MAX_CONSOLE_BUF);
      broadcast(watcher, { __event: 'console', targetId: watcher.targetId, entry });
      break;
    }
    case 'Log.entryAdded': {
      const e = params.entry || {};
      const entry = {
        ts: now,
        type: e.level || 'info',
        text: e.text || '',
        ...(e.url ? { url: e.url } : {}),
      };
      pushBounded(watcher.consoleBuf, entry, MAX_CONSOLE_BUF);
      broadcast(watcher, { __event: 'console', targetId: watcher.targetId, entry });
      break;
    }
    case 'Network.requestWillBeSent': {
      const reqId = params.requestId;
      const key = reqKey(sid, reqId);
      // Preserve redirect hops as distinct records so redirect Set-Cookie stays intact.
      if (params.redirectResponse) {
        const prev = watcher.networkMap.get(key);
        if (prev) {
          if (prev.status === null && params.redirectResponse.status !== undefined) {
            prev.status = params.redirectResponse.status;
          }
          if (params.redirectResponse.mimeType && !prev.mime) {
            prev.mime = params.redirectResponse.mimeType;
          }
          if (params.redirectResponse.headers) {
            prev.responseHeaders = mergeHeaders(prev.responseHeaders, params.redirectResponse.headers);
          }
          prev.isRedirectHop = true;
          prev.doneTs = now;
        }
      }
      const rec = {
        seq: watcher.nextReqSeq++,
        ts: now,
        id: reqId,
        sessionId: sid,
        targetType: childInfo ? childInfo.type : 'page',
        targetUrl: childInfo ? childInfo.url : '',
        method: params.request?.method || 'GET',
        url: params.request?.url || '',
        resourceType: params.type || '',
        initiator: summarizeInitiator(params.initiator),
        redirectedFrom: params.redirectResponse ? (params.redirectResponse.url || null) : null,
        requestHeaders: params.request?.headers || {},
        extraRequestHeaders: {},
        associatedCookies: [],
        postData: params.request?.postData ?? null,
        hasPostData: Boolean(params.request?.hasPostData),
        status: null,
        mime: '',
        size: 0,
        error: null,
        responseHeaders: {},
        extraResponseHeaders: {},
        blockedCookies: [],
        bodyCached: false,
        doneTs: null,
      };
      // Apply any ExtraInfo events that raced ahead of requestWillBeSent (only on non-redirect initial request).
      if (!params.redirectResponse) {
        const orphanReq = watcher.orphanExtraReq.get(key);
        if (orphanReq) {
          rec.extraRequestHeaders = mergeHeaders(rec.extraRequestHeaders, orphanReq.headers);
          rec.associatedCookies = orphanReq.associatedCookies || [];
          watcher.orphanExtraReq.delete(key);
        }
        const orphanRes = watcher.orphanExtraRes.get(key);
        if (orphanRes) {
          rec.extraResponseHeaders = mergeHeaders(rec.extraResponseHeaders, orphanRes.headers);
          rec.blockedCookies = orphanRes.blockedCookies || [];
          if (rec.status === null && orphanRes.statusCode !== undefined) {
            rec.status = orphanRes.statusCode;
          }
          watcher.orphanExtraRes.delete(key);
        }
      }
      watcher.networkMap.set(key, rec);
      pushNetworkRec(watcher, rec);
      // Keep networkMap bounded alongside ring buffer
      if (watcher.networkMap.size > MAX_NETWORK_BUF * 2) {
        const keep = new Set(watcher.networkBuf.map((r) => reqKey(r.sessionId, r.id)));
        for (const k of watcher.networkMap.keys()) {
          if (!keep.has(k)) watcher.networkMap.delete(k);
        }
      }
      pruneInflight(watcher, now);
      if (!rec.url.startsWith('data:')) {
        watcher.inflight.set(key, now);
      }
      // Eagerly capture large/omitted POST bodies so they survive navigation.
      if (rec.hasPostData && !rec.postData) {
        daemonSend('Network.getRequestPostData', { requestId: reqId }, sid, 3000)
          .then((res) => {
            if (watchedTabs.get(watcher.targetId) !== watcher) return;
            if (res && typeof res.postData === 'string' && Buffer.byteLength(res.postData, 'utf8') <= MAX_BODY_CACHE_ENTRY_BYTES) {
              rec.postData = res.postData;
            }
          })
          .catch(() => {});
      }
      broadcast(watcher, {
        __event: 'network',
        targetId: watcher.targetId,
        phase: 'request',
        entry: summarizeNetworkRec(rec, false),
        inflight: watcher.inflight.size,
      });
      break;
    }
    case 'Network.requestWillBeSentExtraInfo': {
      const key = reqKey(sid, params.requestId);
      const rec = watcher.networkMap.get(key);
      if (rec) {
        rec.extraRequestHeaders = mergeHeaders(rec.extraRequestHeaders, params.headers || {});
        if (Array.isArray(params.associatedCookies)) {
          rec.associatedCookies = params.associatedCookies;
        }
      } else {
        setBoundedMap(watcher.orphanExtraReq, key, {
          headers: params.headers || {},
          associatedCookies: params.associatedCookies || [],
        }, MAX_ORPHAN_EXTRA);
      }
      break;
    }
    case 'Network.responseReceived': {
      const key = reqKey(sid, params.requestId);
      const rec = watcher.networkMap.get(key);
      if (rec) {
        rec.status = params.response?.status ?? rec.status;
        rec.mime = params.response?.mimeType || rec.mime;
        if (params.response?.headers) {
          rec.responseHeaders = mergeHeaders(rec.responseHeaders, params.response.headers);
        }
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'response',
          entry: summarizeNetworkRec(rec, false),
          inflight: watcher.inflight.size,
        });
      }
      break;
    }
    case 'Network.responseReceivedExtraInfo': {
      const key = reqKey(sid, params.requestId);
      const rec = watcher.networkMap.get(key);
      if (rec) {
        rec.extraResponseHeaders = mergeHeaders(rec.extraResponseHeaders, params.headers || {});
        if (Array.isArray(params.blockedCookies)) {
          rec.blockedCookies = params.blockedCookies;
        }
        if (rec.status === null && params.statusCode !== undefined) {
          rec.status = params.statusCode;
        }
      } else {
        setBoundedMap(watcher.orphanExtraRes, key, {
          headers: params.headers || {},
          blockedCookies: params.blockedCookies || [],
          statusCode: params.statusCode,
        }, MAX_ORPHAN_EXTRA);
      }
      break;
    }
    case 'Network.loadingFinished': {
      const key = reqKey(sid, params.requestId);
      watcher.inflight.delete(key);
      pruneInflight(watcher, now);
      const rec = watcher.networkMap.get(key);
      if (rec) {
        rec.size = params.encodedDataLength || 0;
        rec.doneTs = now;
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'finished',
          entry: summarizeNetworkRec(rec, false),
          inflight: watcher.inflight.size,
        });
        if (
          !rec.isRedirectHop &&
          !rec.error &&
          EAGER_BODY_TYPES.has(String(rec.resourceType || '').toLowerCase()) &&
          rec.size <= MAX_BODY_CACHE_ENTRY_BYTES
        ) {
          daemonSend('Network.getResponseBody', { requestId: rec.id }, sid, 3000)
            .then((res) => {
              if (watchedTabs.get(watcher.targetId) !== watcher) return;
              if (res && typeof res.body === 'string') {
                cacheResponseBody(watcher, rec, res.body, res.base64Encoded);
              }
            })
            .catch(() => {});
        }
      }
      break;
    }
    case 'Network.loadingFailed': {
      const key = reqKey(sid, params.requestId);
      watcher.inflight.delete(key);
      pruneInflight(watcher, now);
      const rec = watcher.networkMap.get(key);
      if (rec) {
        rec.error = params.errorText || 'failed';
        rec.doneTs = now;
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'failed',
          entry: summarizeNetworkRec(rec, false),
          inflight: watcher.inflight.size,
        });
      }
      break;
    }
    case 'Network.webSocketCreated': {
      const key = reqKey(sid, params.requestId);
      setBoundedMap(watcher.wsUrls, key, params.url || '', MAX_WS_BUF);
      const entry = { ts: now, dir: 'open', id: params.requestId, url: params.url || '' };
      pushBounded(watcher.wsBuf, entry, MAX_WS_BUF);
      broadcast(watcher, { __event: 'ws', targetId: watcher.targetId, entry });
      break;
    }
    case 'Network.webSocketFrameSent':
    case 'Network.webSocketFrameReceived': {
      const key = reqKey(sid, params.requestId);
      const dir = method === 'Network.webSocketFrameSent' ? 'send' : 'recv';
      const rawPayload = params.response?.payloadData ?? '';
      const truncated = rawPayload.length > MAX_WS_PAYLOAD;
      const entry = {
        ts: now,
        dir,
        id: params.requestId,
        url: watcher.wsUrls.get(key) || '',
        opcode: params.response?.opcode,
        payload: truncated ? rawPayload.slice(0, MAX_WS_PAYLOAD) : rawPayload,
        ...(truncated ? { truncated: true, totalLength: rawPayload.length } : {}),
      };
      pushBounded(watcher.wsBuf, entry, MAX_WS_BUF);
      broadcast(watcher, { __event: 'ws', targetId: watcher.targetId, entry });
      break;
    }
    case 'Network.webSocketClosed': {
      const key = reqKey(sid, params.requestId);
      const entry = { ts: now, dir: 'close', id: params.requestId, url: watcher.wsUrls.get(key) || '' };
      watcher.wsUrls.delete(key);
      pushBounded(watcher.wsBuf, entry, MAX_WS_BUF);
      broadcast(watcher, { __event: 'ws', targetId: watcher.targetId, entry });
      break;
    }
    case 'Page.frameNavigated': {
      if (params.frame && !params.frame.parentId) {
        const entry = { ts: now, type: 'navigated', url: params.frame.url || '' };
        pushBounded(watcher.navBuf, entry, MAX_NAV_BUF);
        broadcast(watcher, { __event: 'nav', targetId: watcher.targetId, entry });
      }
      break;
    }
    case 'Page.loadEventFired': {
      const entry = { ts: now, type: 'load', url: '' };
      pushBounded(watcher.navBuf, entry, MAX_NAV_BUF);
      broadcast(watcher, { __event: 'nav', targetId: watcher.targetId, entry });
      break;
    }
    case 'Runtime.bindingCalled': {
      if (params.name === '__cdpNotify' && params.payload) {
        let msg;
        try { msg = JSON.parse(params.payload); } catch { return; }
        if (msg && msg.type === 'preempt') {
          const reason = msg.reason || 'user';
          const ts = msg.ts || now;
          watcher.preempted = { reason, ts };
          broadcast(watcher, { __event: 'preempt', targetId: watcher.targetId, reason, ts });
        }
      }
      break;
    }
    default:
      break;
  }
}

async function installOverlayOnWatcher(watcher) {
  if (!watcher.overlayScriptId) {
    const res = await daemonSend('Page.addScriptToEvaluateOnNewDocument', { source: OVERLAY_BOOTSTRAP_SCRIPT }, watcher.sessionId);
    watcher.overlayScriptId = res?.identifier || null;
  }
  await daemonSend('Runtime.evaluate', { expression: OVERLAY_BOOTSTRAP_SCRIPT, returnByValue: true }, watcher.sessionId);
  await daemonSend('Runtime.evaluate', { expression: `window.__cdpOverlay && window.__cdpOverlay.setStatus('Watching', 'watching')`, returnByValue: true }, watcher.sessionId);
  watcher.overlayEnabled = true;
}

async function enableFramesOnWatcher(watcher) {
  await daemonSend('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  }, watcher.sessionId);
  watcher.framesEnabled = true;
}

async function startWatch(targetId, { overlay = false, frames = false } = {}) {
  await ensureConnected(DEFAULT_CONNECT_TIMEOUT);
  const existing = watchedTabs.get(targetId);
  if (existing) {
    if (overlay) {
      await installOverlayOnWatcher(existing);
    }
    if (frames && !existing.framesEnabled) {
      await enableFramesOnWatcher(existing);
    }
    return {
      ok: true,
      targetId,
      sessionId: existing.sessionId,
      alreadyWatching: true,
      overlayEnabled: Boolean(existing.overlayEnabled),
      framesEnabled: Boolean(existing.framesEnabled),
      childTargets: existing.childSessions.size,
    };
  }

  const { sessionId } = await daemonSend('Target.attachToTarget', { targetId, flatten: true });
  const watcher = {
    targetId,
    sessionId,
    startedAt: Date.now(),
    overlayEnabled: false,
    overlayScriptId: null,
    framesEnabled: false,
    childSessions: new Map(),
    bodyCache: new Map(),
    bodyCacheBytes: 0,
    nextReqSeq: 1,
    consoleBuf: [],
    networkMap: new Map(),
    networkBuf: [],
    orphanExtraReq: new Map(),
    orphanExtraRes: new Map(),
    wsUrls: new Map(),
    wsBuf: [],
    inflight: new Map(),
    navBuf: [],
    preempted: null,
    subscribers: new Set(),
  };
  watchedTabs.set(targetId, watcher);
  watcherSessions.set(sessionId, watcher);

  try {
    await daemonSend('Page.enable', {}, sessionId);
    await daemonSend('Runtime.enable', {}, sessionId);
    await daemonSend('Log.enable', {}, sessionId);
    await daemonSend('Network.enable', {}, sessionId);
    await daemonSend('Runtime.addBinding', { name: '__cdpNotify' }, sessionId);
    if (overlay) {
      await installOverlayOnWatcher(watcher);
    }
    if (frames) {
      await enableFramesOnWatcher(watcher);
    }
  } catch (err) {
    teardownWatcher(targetId, 'detached');
    try { await daemonSend('Target.detachFromTarget', { sessionId }); } catch {}
    throw err;
  }

  return {
    ok: true,
    targetId,
    sessionId,
    alreadyWatching: false,
    overlayEnabled: watcher.overlayEnabled,
    framesEnabled: watcher.framesEnabled,
    childTargets: watcher.childSessions.size,
  };
}

async function stopWatch(targetId) {
  const watcher = watchedTabs.get(targetId);
  if (!watcher) return { ok: true, targetId, wasWatching: false };
  const sid = watcher.sessionId;
  const overlayScriptId = watcher.overlayScriptId;
  const framesEnabled = watcher.framesEnabled;
  const childSids = [...watcher.childSessions.keys()];
  teardownWatcher(targetId, 'unwatched');
  if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
    if (framesEnabled) {
      try {
        await daemonSend('Target.setAutoAttach', {
          autoAttach: false,
          waitForDebuggerOnStart: false,
          flatten: true,
        }, sid, 3000);
      } catch {}
    }
    for (const childSid of childSids) {
      try { await daemonSend('Target.detachFromTarget', { sessionId: childSid }, undefined, 3000); } catch {}
    }
    if (overlayScriptId) {
      try { await daemonSend('Page.removeScriptToEvaluateOnNewDocument', { identifier: overlayScriptId }, sid, 3000); } catch {}
    }
    try { await daemonSend('Target.detachFromTarget', { sessionId: sid }, undefined, 5000); } catch {}
  }
  return { ok: true, targetId, wasWatching: true };
}

function getFilteredEvents(watcher, { kind = 'all', sinceTs = 0, filter = '', status = '', resourceTypes = [], full = false, clear = false, limit = 0 } = {}) {
  const since = Number(sinceTs) || 0;
  const filt = filter ? String(filter).toLowerCase() : '';
  const stat = status ? String(status) : '';
  const typeSet = new Set((resourceTypes || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean));
  const maxItems = Number(limit) > 0 ? Math.floor(Number(limit)) : 0;

  const includeConsole = kind === 'all' || kind === 'console';
  const includeNetwork = kind === 'all' || kind === 'network';
  const includeNav = kind === 'all' || kind === 'nav';
  const includeWs = kind === 'all' || kind === 'ws';

  let consoleEvents = includeConsole
    ? watcher.consoleBuf.filter((e) => {
        if (since && e.ts < since) return false;
        if (filt && !String(e.text).toLowerCase().includes(filt)) return false;
        return true;
      })
    : [];

  let networkEvents = includeNetwork
    ? watcher.networkBuf
        .filter((e) => {
          if (since && e.ts < since && (!e.doneTs || e.doneTs < since)) return false;
          if (filt && !String(e.url).toLowerCase().includes(filt)) return false;
          if (stat && !String(e.status ?? '').startsWith(stat)) return false;
          if (typeSet.size && !typeSet.has(String(e.resourceType || '').toLowerCase())) return false;
          return true;
        })
        .map((e) => summarizeNetworkRec(e, Boolean(full)))
    : [];
  const totalNetwork = networkEvents.length;

  let navEvents = includeNav
    ? watcher.navBuf.filter((e) => {
        if (since && e.ts < since) return false;
        if (filt && !String(e.url).toLowerCase().includes(filt)) return false;
        return true;
      })
    : [];

  let wsEvents = includeWs
    ? watcher.wsBuf.filter((e) => {
        if (since && e.ts < since) return false;
        if (filt && !String(e.url).toLowerCase().includes(filt) && !String(e.payload || '').toLowerCase().includes(filt)) return false;
        return true;
      })
    : [];

  if (maxItems > 0) {
    consoleEvents = consoleEvents.slice(-maxItems);
    networkEvents = networkEvents.slice(-maxItems);
    navEvents = navEvents.slice(-maxItems);
    wsEvents = wsEvents.slice(-maxItems);
  }

  pruneInflight(watcher);
  const inflight = watcher.inflight.size;

  if (clear) {
    if (includeConsole) watcher.consoleBuf.length = 0;
    if (includeNetwork) {
      watcher.networkBuf.length = 0;
      watcher.networkMap.clear();
      watcher.orphanExtraReq.clear();
      watcher.orphanExtraRes.clear();
      watcher.bodyCache.clear();
      watcher.bodyCacheBytes = 0;
    }
    if (includeNav) watcher.navBuf.length = 0;
    if (includeWs) watcher.wsBuf.length = 0;
  }

  return {
    ok: true,
    targetId: watcher.targetId,
    inflight,
    totalNetwork,
    console: consoleEvents,
    network: networkEvents,
    nav: navEvents,
    ws: wsEvents,
  };
}

async function getRequestDetail(watcher, ref, { fetchBody = true, fetchPostData = true } = {}) {
  const cleanRef = String(ref || '').trim().replace(/^#/, '');
  if (!cleanRef) throw new Error('Missing request sequence or requestId');

  let rec = null;
  if (/^\d+$/.test(cleanRef)) {
    const seq = Number(cleanRef);
    rec = watcher.networkBuf.find((r) => r.seq === seq) || null;
  }
  if (!rec) {
    // Search newest-first for id prefix match
    for (let i = watcher.networkBuf.length - 1; i >= 0; i--) {
      const r = watcher.networkBuf[i];
      if (String(r.id).startsWith(cleanRef)) {
        rec = r;
        break;
      }
    }
  }
  if (!rec) {
    throw new Error(`Request "${ref}" not found in buffer (${watcher.networkBuf.length} buffered). Run "chrome-cdp-live -t <tab> events network" to see IDs.`);
  }

  const reqSid = rec.sessionId || watcher.sessionId;
  let postData = rec.postData;
  if (fetchPostData && rec.hasPostData && !postData) {
    try {
      const res = await daemonSend('Network.getRequestPostData', { requestId: rec.id }, reqSid, 5000);
      if (res && typeof res.postData === 'string') {
        postData = res.postData;
        if (Buffer.byteLength(postData, 'utf8') <= MAX_BODY_CACHE_ENTRY_BYTES) {
          rec.postData = postData;
        }
      }
    } catch {}
  }

  let body = null;
  let base64Encoded = false;
  let bodyError = null;
  let bodySource = null;
  if (fetchBody && rec.isRedirectHop) {
    bodyError = 'redirect hop (body belongs to following request)';
  } else if (fetchBody && !rec.error) {
    const cached = watcher.bodyCache.get(rec.seq);
    if (cached) {
      body = cached.body;
      base64Encoded = Boolean(cached.base64Encoded);
      bodySource = 'cache';
    } else {
      try {
        const res = await daemonSend('Network.getResponseBody', { requestId: rec.id }, reqSid, 5000);
        if (res) {
          body = res.body;
          base64Encoded = Boolean(res.base64Encoded);
          bodySource = 'live';
          if (typeof body === 'string') {
            cacheResponseBody(watcher, rec, body, base64Encoded);
          }
        }
      } catch (err) {
        bodyError = err.message || String(err);
      }
    }
  }

  return {
    ok: true,
    request: {
      seq: rec.seq,
      id: rec.id,
      ts: rec.ts,
      doneTs: rec.doneTs,
      method: rec.method,
      url: rec.url,
      resourceType: rec.resourceType || '',
      targetType: rec.targetType || 'page',
      targetUrl: rec.targetUrl || '',
      initiator: rec.initiator || null,
      redirectedFrom: rec.redirectedFrom || null,
      status: rec.status,
      mime: rec.mime,
      size: rec.size,
      error: rec.error,
      requestHeaders: mergeHeaders(rec.requestHeaders, rec.extraRequestHeaders),
      postData,
      responseHeaders: mergeHeaders(rec.responseHeaders, rec.extraResponseHeaders),
      associatedCookies: rec.associatedCookies || [],
      blockedCookies: rec.blockedCookies || [],
      body,
      base64Encoded,
      bodySource,
      bodyError,
    },
  };
}

function ensureConnected(timeoutMs = DEFAULT_CONNECT_TIMEOUT) {
  if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
    return Promise.resolve(upstreamUrl);
  }
  if (connectPromise) return connectPromise;

  connectPromise = (async () => {
    const url = resolveWsUrl();
    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url);
      upstreamWs = ws;
      upstreamUrl = url;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (upstreamWs === ws) resetUpstream('Timed out connecting to Chrome');
        else try { ws.close(); } catch {}
        reject(new Error(
          `Timed out connecting to ${url} after ${timeoutMs}ms. ` +
          `Check if Chrome is showing an "Allow remote debugging" prompt.`
        ));
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      ws.onmessage = (ev) => {
        const raw = typeof ev.data === 'string'
          ? ev.data
          : (ev.data instanceof ArrayBuffer ? Buffer.from(ev.data).toString('utf8') : String(ev.data));
        let data;
        try {
          data = JSON.parse(raw);
        } catch {
          return;
        }
        if (data.id !== undefined) {
          const entry = pending.get(data.id);
          if (!entry) return;
          pending.delete(data.id);
          if (entry.internal) {
            clearTimeout(entry.timer);
            if (data.error) {
              const detail = data.error.data ? ` (${data.error.data})` : '';
              entry.reject(new Error(`CDP error ${data.error.code}: ${data.error.message}${detail}`));
            } else {
              entry.resolve(data.result);
            }
            return;
          }
          if (entry.method === 'Target.attachToTarget' && data.result && data.result.sessionId && entry.client) {
            sessionOwners.set(data.result.sessionId, entry.client);
            entry.client.sessions.add(data.result.sessionId);
          } else if (entry.method === 'Target.detachFromTarget' && entry.sessionId) {
            const owner = sessionOwners.get(entry.sessionId);
            if (owner) owner.sessions.delete(entry.sessionId);
            sessionOwners.delete(entry.sessionId);
          }
          if (entry.client && entry.clientId !== undefined) {
            const reply = data.error
              ? { id: entry.clientId, error: data.error }
              : { id: entry.clientId, result: data.result };
            sendLine(entry.client, reply);
          }
        } else if (data.method) {
          if (data.method === 'Target.detachedFromTarget' && data.params && data.params.sessionId) {
            const sid = data.params.sessionId;
            const owner = sessionOwners.get(sid);
            if (owner) owner.sessions.delete(sid);
            sessionOwners.delete(sid);
            const w = watcherSessions.get(sid);
            if (w) {
              if (w.sessionId === sid) teardownWatcher(w.targetId, 'detached');
              else detachChildSession(w, sid);
            }
          }
          if (data.method === 'Target.targetDestroyed' && data.params && data.params.targetId) {
            snapshotCache.delete(data.params.targetId);
            teardownWatcher(data.params.targetId, 'detached');
          }
          if (data.sessionId) {
            const watcher = watcherSessions.get(data.sessionId);
            if (watcher) {
              handleWatcherEvent(watcher, data.method, data.params || {}, data.sessionId);
            }
            const owner = sessionOwners.get(data.sessionId);
            if (owner) sendLine(owner, data);
          } else {
            for (const c of clients) sendLine(c, data);
          }
        }
      };

      ws.onerror = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (upstreamWs === ws) resetUpstream('WebSocket error');
          reject(new Error(`WebSocket error connecting to ${url}: ${err.message || err.type || 'connection failed'}`));
        }
      };

      ws.onclose = (ev) => {
        const msg = `WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`;
        if (upstreamWs === ws) resetUpstream(msg);
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(msg));
        }
      };
    });
    return upstreamUrl;
  })().finally(() => {
    connectPromise = null;
  });

  return connectPromise;
}

async function handleControl(client, msg) {
  const op = msg.__daemon;
  const ctrlId = msg.__ctrlId;
  const reply = (obj) => {
    const out = { __daemon: op, ...obj };
    if (ctrlId !== undefined) out.__ctrlId = ctrlId;
    sendLine(client, out);
  };

  try {
    switch (op) {
      case 'status':
        reply({
          ok: true,
          connected: Boolean(upstreamWs && upstreamWs.readyState === WebSocket.OPEN),
          wsUrl: upstreamUrl,
          clients: clients.size,
          sessions: sessionOwners.size,
          watchers: watchedTabs.size,
        });
        return;

      case 'reconnect':
        resetUpstream('Daemon reconnect requested');
        reply({ ok: true });
        return;

      case 'connect': {
        const wsUrl = await ensureConnected(msg.timeoutMs || DEFAULT_CONNECT_TIMEOUT);
        reply({ ok: true, wsUrl });
        return;
      }

      case 'watch': {
        if (!msg.targetId) throw new Error('Missing targetId for watch');
        const res = await startWatch(msg.targetId, { overlay: Boolean(msg.overlay), frames: Boolean(msg.frames) });
        reply(res);
        return;
      }

      case 'unwatch': {
        if (!msg.targetId) throw new Error('Missing targetId for unwatch');
        const res = await stopWatch(msg.targetId);
        reply(res);
        return;
      }

      case 'watchers': {
        const list = [];
        for (const w of watchedTabs.values()) {
          pruneInflight(w);
          list.push({
            targetId: w.targetId,
            startedAt: w.startedAt,
            overlayEnabled: Boolean(w.overlayEnabled),
            framesEnabled: Boolean(w.framesEnabled),
            childTargets: w.childSessions.size,
            cachedBodies: w.bodyCache.size,
            cachedBodyKB: Math.round(w.bodyCacheBytes / 1024),
            consoleCount: w.consoleBuf.length,
            networkCount: w.networkBuf.length,
            inflightCount: w.inflight.size,
            navCount: w.navBuf.length,
            wsCount: w.wsBuf.length,
            preempted: w.preempted,
            subscribers: w.subscribers.size,
          });
        }
        reply({ ok: true, watchers: list });
        return;
      }

      case 'events': {
        const w = watchedTabs.get(msg.targetId);
        if (!w) {
          reply({ ok: false, notWatched: true, error: `Tab ${msg.targetId} is not being watched. Run "chrome-cdp-live -t <tab> watch" first.` });
          return;
        }
        reply(getFilteredEvents(w, {
          kind: msg.kind || 'all',
          sinceTs: msg.sinceTs || 0,
          filter: msg.filter || '',
          status: msg.status || '',
          resourceTypes: msg.resourceTypes || [],
          full: Boolean(msg.full),
          clear: Boolean(msg.clear),
          limit: msg.limit ? Number(msg.limit) : 0,
        }));
        return;
      }

      case 'req': {
        const w = watchedTabs.get(msg.targetId);
        if (!w) {
          reply({ ok: false, notWatched: true, error: `Tab ${msg.targetId} is not being watched. Run "chrome-cdp-live -t <tab> watch" first.` });
          return;
        }
        const detail = await getRequestDetail(w, msg.ref, {
          fetchBody: msg.fetchBody !== false,
          fetchPostData: msg.fetchPostData !== false,
        });
        reply(detail);
        return;
      }

      case 'snapshot_cache': {
        const targetId = msg.targetId;
        if (!targetId) throw new Error('Missing targetId for snapshot_cache');
        if (msg.op === 'get') {
          reply({ ok: true, snapshot: snapshotCache.get(targetId) || null });
        } else if (msg.op === 'set') {
          snapshotCache.set(targetId, msg.snapshot);
          reply({ ok: true });
        } else if (msg.op === 'clear') {
          snapshotCache.delete(targetId);
          reply({ ok: true });
        } else {
          throw new Error(`Unknown snapshot_cache op "${msg.op}"`);
        }
        return;
      }

      case 'preempt_status': {
        const w = watchedTabs.get(msg.targetId);
        reply({ ok: true, watched: Boolean(w), preempted: w ? w.preempted : null });
        return;
      }

      case 'preempt_clear': {
        const w = watchedTabs.get(msg.targetId);
        if (w) w.preempted = null;
        reply({ ok: true, watched: Boolean(w) });
        return;
      }

      case 'subscribe': {
        const w = watchedTabs.get(msg.targetId);
        if (!w) {
          reply({ ok: false, notWatched: true, error: `Tab ${msg.targetId} is not being watched.` });
          return;
        }
        w.subscribers.add(client);
        pruneInflight(w);
        reply({ ok: true, targetId: msg.targetId, inflight: w.inflight.size });
        return;
      }

      case 'unsubscribe': {
        const w = watchedTabs.get(msg.targetId);
        if (w) w.subscribers.delete(client);
        reply({ ok: true, targetId: msg.targetId });
        return;
      }

      default:
        reply({ ok: false, error: `Unknown daemon command "${op}"` });
    }
  } catch (err) {
    reply({ ok: false, error: err.message || String(err) });
  }
}

async function handleMessage(client, msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.__daemon) {
    await handleControl(client, msg);
    return;
  }

  if (msg.method) {
    try {
      await ensureConnected(DEFAULT_CONNECT_TIMEOUT);
    } catch (err) {
      sendLine(client, { id: msg.id, error: { code: -32000, message: err.message || String(err) } });
      return;
    }
    const uid = daemonNextId++;
    pending.set(uid, {
      client,
      clientId: msg.id,
      method: msg.method,
      sessionId: msg.params && msg.params.sessionId,
    });
    const payload = { id: uid, method: msg.method, params: msg.params || {} };
    if (msg.sessionId) payload.sessionId = msg.sessionId;
    try {
      upstreamWs.send(JSON.stringify(payload));
    } catch (err) {
      pending.delete(uid);
      sendLine(client, { id: msg.id, error: { code: -32000, message: err.message || String(err) } });
    }
  }
}

function cleanupClient(client) {
  clients.delete(client);
  for (const w of watchedTabs.values()) {
    w.subscribers.delete(client);
  }
  for (const sid of client.sessions) {
    sessionOwners.delete(sid);
    if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
      const uid = daemonNextId++;
      try {
        upstreamWs.send(JSON.stringify({ id: uid, method: 'Target.detachFromTarget', params: { sessionId: sid } }));
      } catch {}
    }
  }
  client.sessions.clear();
  for (const [uid, entry] of pending) {
    if (!entry.internal && entry.client === client) {
      entry.client = null;
      pending.delete(uid);
    }
  }
}

function startServer() {
  const dir = path.dirname(SOCK_PATH);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(SOCK_PATH)) {
    try { fs.unlinkSync(SOCK_PATH); } catch {}
  }

  const server = net.createServer((socket) => {
    const client = { socket, sessions: new Set() };
    clients.add(client);
    let buffer = '';

    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        handleMessage(client, msg);
      }
    });

    socket.on('close', () => cleanupClient(client));
    socket.on('error', () => cleanupClient(client));
  });

  server.listen(SOCK_PATH, () => {
    try { fs.chmodSync(SOCK_PATH, 0o600); } catch {}
    console.log(`chrome-cdp-live-daemon listening on ${SOCK_PATH}`);
  });

  const shutdown = () => {
    resetUpstream('Daemon shutting down');
    server.close(() => {
      try { if (fs.existsSync(SOCK_PATH)) fs.unlinkSync(SOCK_PATH); } catch {}
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 1000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer();
