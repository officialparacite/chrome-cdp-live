#!/usr/bin/env node
/**
 * chrome-cdp-daemon (live): Persistent Chrome DevTools Protocol WebSocket
 * multiplexer with zero-video, zero-audio event-driven per-tab watchers,
 * bounded console/network/nav ring buffers, snapshot cache, preemption routing,
 * and NDJSON pub/sub streaming.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { OVERLAY_BOOTSTRAP_SCRIPT } from './chrome-cdp-overlay.mjs';

const SOCK_PATH = process.env.CHROME_CDP_SOCKET || path.join(os.homedir(), '.local/state/chrome-cdp-live/daemon.sock');
const DEFAULT_CONNECT_TIMEOUT = 30000;
const MAX_CONSOLE_BUF = 200;
const MAX_NETWORK_BUF = 200;
const MAX_NAV_BUF = 50;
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

function teardownWatcher(targetId, reason = 'detached') {
  const watcher = watchedTabs.get(targetId);
  if (!watcher) return false;
  watchedTabs.delete(targetId);
  watcherSessions.delete(watcher.sessionId);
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

function handleWatcherEvent(watcher, method, params) {
  const now = Date.now();
  switch (method) {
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
      const rec = {
        ts: now,
        id: reqId,
        method: params.request?.method || 'GET',
        url: params.request?.url || '',
        status: null,
        mime: '',
        size: 0,
        error: null,
        doneTs: null,
      };
      watcher.networkMap.set(reqId, rec);
      pushBounded(watcher.networkBuf, rec, MAX_NETWORK_BUF);
      // Keep networkMap bounded alongside ring buffer
      if (watcher.networkMap.size > MAX_NETWORK_BUF * 2) {
        const keep = new Set(watcher.networkBuf.map((r) => r.id));
        for (const k of watcher.networkMap.keys()) {
          if (!keep.has(k)) watcher.networkMap.delete(k);
        }
      }
      pruneInflight(watcher, now);
      if (!rec.url.startsWith('data:')) {
        watcher.inflight.set(reqId, now);
      }
      broadcast(watcher, {
        __event: 'network',
        targetId: watcher.targetId,
        phase: 'request',
        entry: rec,
        inflight: watcher.inflight.size,
      });
      break;
    }
    case 'Network.responseReceived': {
      const rec = watcher.networkMap.get(params.requestId);
      if (rec) {
        rec.status = params.response?.status ?? null;
        rec.mime = params.response?.mimeType || '';
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'response',
          entry: rec,
          inflight: watcher.inflight.size,
        });
      }
      break;
    }
    case 'Network.loadingFinished': {
      watcher.inflight.delete(params.requestId);
      pruneInflight(watcher, now);
      const rec = watcher.networkMap.get(params.requestId);
      if (rec) {
        rec.size = params.encodedDataLength || 0;
        rec.doneTs = now;
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'finished',
          entry: rec,
          inflight: watcher.inflight.size,
        });
      }
      break;
    }
    case 'Network.loadingFailed': {
      watcher.inflight.delete(params.requestId);
      pruneInflight(watcher, now);
      const rec = watcher.networkMap.get(params.requestId);
      if (rec) {
        rec.error = params.errorText || 'failed';
        rec.doneTs = now;
        broadcast(watcher, {
          __event: 'network',
          targetId: watcher.targetId,
          phase: 'failed',
          entry: rec,
          inflight: watcher.inflight.size,
        });
      }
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
  await daemonSend('Page.addScriptToEvaluateOnNewDocument', { source: OVERLAY_BOOTSTRAP_SCRIPT }, watcher.sessionId);
  await daemonSend('Runtime.evaluate', { expression: OVERLAY_BOOTSTRAP_SCRIPT, returnByValue: true }, watcher.sessionId);
  await daemonSend('Runtime.evaluate', { expression: `window.__cdpOverlay && window.__cdpOverlay.setStatus('Watching', 'watching')`, returnByValue: true }, watcher.sessionId);
  watcher.overlayEnabled = true;
}

async function startWatch(targetId, { overlay = false } = {}) {
  await ensureConnected(DEFAULT_CONNECT_TIMEOUT);
  const existing = watchedTabs.get(targetId);
  if (existing) {
    if (overlay) {
      await installOverlayOnWatcher(existing);
    }
    return {
      ok: true,
      targetId,
      sessionId: existing.sessionId,
      alreadyWatching: true,
      overlayEnabled: Boolean(existing.overlayEnabled),
    };
  }

  const { sessionId } = await daemonSend('Target.attachToTarget', { targetId, flatten: true });
  const watcher = {
    targetId,
    sessionId,
    startedAt: Date.now(),
    overlayEnabled: false,
    consoleBuf: [],
    networkMap: new Map(),
    networkBuf: [],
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
  };
}

async function stopWatch(targetId) {
  const watcher = watchedTabs.get(targetId);
  if (!watcher) return { ok: true, targetId, wasWatching: false };
  const sid = watcher.sessionId;
  teardownWatcher(targetId, 'unwatched');
  if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN) {
    try { await daemonSend('Target.detachFromTarget', { sessionId: sid }, undefined, 5000); } catch {}
  }
  return { ok: true, targetId, wasWatching: true };
}

function getFilteredEvents(watcher, { kind = 'all', sinceTs = 0, filter = '', status = '', clear = false } = {}) {
  const since = Number(sinceTs) || 0;
  const filt = filter ? String(filter).toLowerCase() : '';
  const stat = status ? String(status) : '';

  const includeConsole = kind === 'all' || kind === 'console';
  const includeNetwork = kind === 'all' || kind === 'network';
  const includeNav = kind === 'all' || kind === 'nav';

  const consoleEvents = includeConsole
    ? watcher.consoleBuf.filter((e) => {
        if (since && e.ts < since) return false;
        if (filt && !String(e.text).toLowerCase().includes(filt)) return false;
        return true;
      })
    : [];

  const networkEvents = includeNetwork
    ? watcher.networkBuf.filter((e) => {
        if (since && e.ts < since && (!e.doneTs || e.doneTs < since)) return false;
        if (filt && !String(e.url).toLowerCase().includes(filt)) return false;
        if (stat && !String(e.status ?? '').startsWith(stat)) return false;
        return true;
      })
    : [];

  const navEvents = includeNav
    ? watcher.navBuf.filter((e) => {
        if (since && e.ts < since) return false;
        if (filt && !String(e.url).toLowerCase().includes(filt)) return false;
        return true;
      })
    : [];

  pruneInflight(watcher);
  const inflight = watcher.inflight.size;

  if (clear) {
    if (includeConsole) watcher.consoleBuf.length = 0;
    if (includeNetwork) {
      watcher.networkBuf.length = 0;
      watcher.networkMap.clear();
    }
    if (includeNav) watcher.navBuf.length = 0;
  }

  return {
    ok: true,
    targetId: watcher.targetId,
    inflight,
    console: consoleEvents,
    network: networkEvents,
    nav: navEvents,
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
            if (w) teardownWatcher(w.targetId, 'detached');
          }
          if (data.method === 'Target.targetDestroyed' && data.params && data.params.targetId) {
            snapshotCache.delete(data.params.targetId);
            teardownWatcher(data.params.targetId, 'detached');
          }
          if (data.sessionId) {
            const watcher = watcherSessions.get(data.sessionId);
            if (watcher) {
              handleWatcherEvent(watcher, data.method, data.params || {});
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
        const res = await startWatch(msg.targetId, { overlay: Boolean(msg.overlay) });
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
            consoleCount: w.consoleBuf.length,
            networkCount: w.networkBuf.length,
            inflightCount: w.inflight.size,
            navCount: w.navBuf.length,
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
          reply({ ok: false, notWatched: true, error: `Tab ${msg.targetId} is not being watched. Run "chrome-cdp -t <tab> watch" first.` });
          return;
        }
        reply(getFilteredEvents(w, {
          kind: msg.kind || 'all',
          sinceTs: msg.sinceTs || 0,
          filter: msg.filter || '',
          status: msg.status || '',
          clear: Boolean(msg.clear),
        }));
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
    console.log(`chrome-cdp-daemon (live) listening on ${SOCK_PATH}`);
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
