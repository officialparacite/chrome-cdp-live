#!/usr/bin/env node
/**
 * chrome-cdp-live: Zero-dependency Chrome DevTools Protocol CLI with
 * event-driven daemon watchers, instant buffered console/network/nav events,
 * snapshot diffing, combined action+diff receipts, and optional Shadow-DOM
 * overlays with instant user preemption (zero video, zero audio).
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  overlayAnnotate,
  overlayClear,
  overlayCursor,
  overlayHighlight,
  overlayStatus,
} from './chrome-cdp-live-overlay.mjs';
import {
  DEFAULT_DECIDE_MODEL,
  DEFAULT_OLLAMA_HOST,
  checkPage,
  decideElement,
  triageNetwork,
} from './chrome-cdp-live-decide.mjs';

const DEFAULT_TIMEOUT = 15000;
const CONNECT_TIMEOUT = 30000;
const DAEMON_SOCK = process.env.CHROME_CDP_LIVE_SOCKET || process.env.CHROME_CDP_SOCKET || path.join(os.homedir(), '.local/state/chrome-cdp-live/daemon.sock');

const VALUE_FLAGS = new Set([
  'tab', 'timeout', 'max', 'selector', 'text', 'xy', 'button',
  'format', 'quality', 'duration', 'filter', 'status',
  'domain', 'name', 'value', 'url', 'width', 'height', 'dpr', 'ua',
  'since', 'label', 'color', 'ttl', 'state', 'settle', 'response', 'console', 'type',
  'goal', 'model', 'ollama', 'threshold', 'top', 'limit',
]);

const OPTIONAL_NUM_FLAGS = new Set(['network-idle']);

const SHORT_FLAGS = { t: 'tab', h: 'help' };

const KEY_DEFS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

for (let i = 1; i <= 12; i++) {
  KEY_DEFS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        flags[key] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (OPTIONAL_NUM_FLAGS.has(key)) {
          if (i + 1 < argv.length && /^\d+$/.test(argv[i + 1])) {
            flags[key] = argv[++i];
          } else {
            flags[key] = true;
          }
        } else if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else if (arg.length === 2 && arg.startsWith('-') && SHORT_FLAGS[arg[1]]) {
      const key = SHORT_FLAGS[arg[1]];
      if (VALUE_FLAGS.has(key) && i + 1 < argv.length) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function truncateText(str, max) {
  if (!Number.isFinite(max) || max <= 0 || str.length <= max) return str;
  return `${str.slice(0, max)}\n... [truncated, ${str.length} total chars]`;
}

function formatEvalValue(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function formatNetworkLine(r) {
  const seq = r.seq !== undefined ? `[#${r.seq}] ` : '';
  const targetTag = r.targetType && r.targetType !== 'page' ? `[${r.targetType}] ` : '';
  const st = r.error ? `ERR:${r.error}` : (r.status ?? 'PENDING');
  const meta = [r.resourceType, r.mime, r.size ? `${r.size}B` : ''].filter(Boolean).join(', ');
  const reqTags = [];
  if (r.hasCookie) reqTags.push('Cookie');
  if (r.hasAuth) reqTags.push('Auth');
  if (r.hasPostData) reqTags.push('body');
  const resTags = [];
  if (r.hasSetCookie) resTags.push('Set-Cookie');
  const tagParts = [];
  if (reqTags.length) tagParts.push(`req:${reqTags.join(',')}`);
  if (resTags.length) tagParts.push(`res:${resTags.join(',')}`);
  const tags = tagParts.length ? ` [${tagParts.join(' | ')}]` : '';
  const redir = r.redirectedFrom ? ` (redirected)` : '';
  return `${seq}${targetTag}[${st}] ${r.method} ${r.url}${meta ? ` (${meta})` : ''}${redir}${tags}`;
}

function formatWsLine(e) {
  if (e.dir === 'open' || e.dir === 'close') {
    return `[ws:${e.dir}] ${e.url || e.id}`;
  }
  const trunc = e.truncated ? ` [truncated, ${e.totalLength} chars]` : '';
  return `[ws:${e.dir}] ${e.url || e.id} ${e.payload}${trunc}`;
}

function formatHeadersBlock(headers) {
  const entries = Object.entries(headers || {});
  if (!entries.length) return '  (none)';
  const lines = [];
  for (const [k, v] of entries) {
    const valStr = String(v ?? '');
    if (valStr.includes('\n')) {
      for (const part of valStr.split(/\r?\n/)) {
        if (part !== '') lines.push(`  ${k}: ${part}`);
      }
    } else {
      lines.push(`  ${k}: ${valStr}`);
    }
  }
  return lines.join('\n');
}

function formatRequestDetail(req, maxChars = 0) {
  const st = req.error ? `ERR:${req.error}` : (req.status ?? 'PENDING');
  const meta = [req.resourceType, req.mime, req.size ? `${req.size}B` : ''].filter(Boolean).join(', ');
  const lines = [`[#${req.seq}] ${req.method} ${req.url} -> ${st}${meta ? ` (${meta})` : ''}`];
  if (req.targetType && req.targetType !== 'page') {
    lines.push(`Target: ${req.targetType}${req.targetUrl ? ` ${req.targetUrl}` : ''}`);
  }
  if (req.redirectedFrom) lines.push(`Redirected from: ${req.redirectedFrom}`);
  if (req.initiator) {
    const init = req.initiator;
    const loc = init.url ? ` ${init.url}${init.line !== undefined ? `:${init.line + 1}${init.col !== undefined ? `:${init.col + 1}` : ''}` : ''}` : '';
    lines.push('\n--- Initiator ---');
    lines.push(`  ${init.type || 'other'}${loc}`);
    for (const f of (init.stack || []).slice(0, 5)) {
      const fLoc = f.url ? `${f.url}${f.line !== undefined ? `:${f.line + 1}${f.col !== undefined ? `:${f.col + 1}` : ''}` : ''}` : '(inline)';
      lines.push(`  ${f.fn || '(anonymous)'} @ ${fLoc}`);
    }
  }
  lines.push('\n--- Request Headers ---');
  lines.push(formatHeadersBlock(req.requestHeaders));
  if (req.postData !== null && req.postData !== undefined && req.postData !== '') {
    lines.push('\n--- Request Body ---');
    lines.push(maxChars > 0 ? truncateText(req.postData, maxChars) : req.postData);
  }
  lines.push('\n--- Response Headers ---');
  lines.push(formatHeadersBlock(req.responseHeaders));
  if (req.blockedCookies && req.blockedCookies.length) {
    lines.push('\n--- Blocked Cookies ---');
    lines.push(JSON.stringify(req.blockedCookies, null, 2));
  }
  const bodyLabel = req.bodySource === 'cache' ? '\n--- Response Body (cached) ---' : '\n--- Response Body ---';
  lines.push(bodyLabel);
  if (req.body !== null && req.body !== undefined) {
    if (req.base64Encoded) {
      lines.push(`[base64, ${req.body.length} chars]`);
    } else {
      lines.push(maxChars > 0 ? truncateText(req.body, maxChars) : req.body);
    }
  } else if (req.bodyError) {
    lines.push(`(unavailable: ${req.bodyError})`);
  } else {
    lines.push('(empty)');
  }
  return lines.join('\n');
}

function shQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function formatCurl(req) {
  const parts = [`curl --compressed -X ${shQuote(req.method || 'GET')} ${shQuote(req.url)}`];
  for (const [k, v] of Object.entries(req.requestHeaders || {})) {
    const lk = k.toLowerCase();
    if (lk.startsWith(':') || lk === 'content-length' || lk === 'accept-encoding') continue;
    const valStr = String(v ?? '');
    if (valStr.includes('\n')) {
      for (const part of valStr.split(/\r?\n/)) {
        if (part !== '') parts.push(`  -H ${shQuote(`${k}: ${part}`)}`);
      }
    } else {
      parts.push(`  -H ${shQuote(`${k}: ${valStr}`)}`);
    }
  }
  if (req.postData !== null && req.postData !== undefined && req.postData !== '') {
    parts.push(`  --data-raw ${shQuote(req.postData)}`);
  }
  return parts.join(' \\\n');
}

function formatConsoleLine(e) {
  return `[${e.type}] ${e.text}${e.url ? ` (${e.url})` : ''}`;
}

function formatNavLine(e) {
  return `[nav:${e.type}] ${e.url || '(load complete)'}`;
}

async function resolveWsUrl() {
  if (process.env.CHROME_CDP_URL) {
    return process.env.CHROME_CDP_URL.trim();
  }
  if (process.env.CHROME_CDP_PORT) {
    const port = process.env.CHROME_CDP_PORT.trim();
    const versionUrl = `http://127.0.0.1:${port}/json/version`;
    let res;
    try {
      res = await fetch(versionUrl, { signal: AbortSignal.timeout(4000) });
    } catch (err) {
      throw new Error(
        `Could not reach ${versionUrl} (${err.message}). ` +
        `Check that Chrome is running with remote debugging enabled.`
      );
    }
    if (!res.ok) {
      throw new Error(`${versionUrl} returned HTTP ${res.status}. If using chrome://inspect/#remote-debugging, unset CHROME_CDP_PORT so DevToolsActivePort is used.`);
    }
    const data = await res.json();
    if (!data.webSocketDebuggerUrl) {
      throw new Error(`No webSocketDebuggerUrl returned by ${versionUrl}.`);
    }
    return data.webSocketDebuggerUrl;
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
    'chrome://inspect/#remote-debugging (or set CHROME_CDP_URL / CHROME_CDP_PORT). ' +
    'Checked:\n  - ' + candidates.join('\n  - ')
  );
}

class CDPClient {
  constructor(url) {
    this.url = url;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.sessions = new Map();
    this.isDaemon = false;
  }

  connect(timeoutMs = CONNECT_TIMEOUT) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { this.ws?.close(); } catch {}
        reject(new Error(
          `Timed out connecting to ${this.url} after ${timeoutMs}ms. ` +
          `Check if Chrome is showing an "Allow remote debugging" prompt or if remote debugging is still enabled.`
        ));
      }, timeoutMs);

      const ws = new WebSocket(this.url);
      this.ws = ws;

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
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (!entry) return;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) {
            const detail = msg.error.data ? ` (${msg.error.data})` : '';
            entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}${detail}`));
          } else {
            entry.resolve(msg.result);
          }
        } else if (msg.method) {
          const set = this.listeners.get(msg.method);
          if (set) {
            for (const fn of [...set]) {
              fn(msg.params || {}, msg.sessionId);
            }
          }
        }
      };

      ws.onerror = (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`WebSocket error connecting to ${this.url}: ${err.message || err.type || 'connection failed'}`));
        }
      };

      ws.onclose = (ev) => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`WebSocket closed (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`));
        }
        this.pending.clear();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`WebSocket closed before open (code=${ev.code}${ev.reason ? `, reason=${ev.reason}` : ''})`));
        }
      };
    });
  }

  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = DEFAULT_TIMEOUT) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async attach(targetId) {
    const cached = this.sessions.get(targetId);
    if (cached) return cached;
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.sessions.set(targetId, sessionId);
    return sessionId;
  }

  close() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      try { this.ws.close(); } catch {}
    }
    this.ws = null;
  }
}

function daemonRequest(sockPath, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const socket = net.createConnection(sockPath);
    const done = (err, res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.end(); socket.destroy(); } catch {}
      if (err) reject(err);
      else resolve(res);
    };
    const timer = setTimeout(() => done(new Error(`Daemon request timed out after ${timeoutMs}ms`)), timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(JSON.stringify(payload) + '\n');
    });
    socket.on('data', (chunk) => {
      buffer += chunk;
      const idx = buffer.indexOf('\n');
      if (idx === -1) return;
      const line = buffer.slice(0, idx).trim();
      try {
        done(null, JSON.parse(line));
      } catch (err) {
        done(err);
      }
    });
    socket.on('error', (err) => done(err));
    socket.on('close', () => {
      if (!settled) done(new Error('Daemon closed connection before replying'));
    });
  });
}

class DaemonCDPClient {
  constructor(sockPath) {
    this.sockPath = sockPath;
    this.socket = null;
    this.nextId = 1;
    this.nextCtrlId = 1;
    this.pending = new Map();
    this.pendingCtrl = new Map();
    this.listeners = new Map();
    this.eventListeners = new Set();
    this.sessions = new Map();
    this.connectWaiter = null;
    this.isDaemon = true;
  }

  connect(timeoutMs = CONNECT_TIMEOUT) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = '';
      const socket = net.createConnection(this.sockPath);
      this.socket = socket;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.connectWaiter = null;
        try { socket.destroy(); } catch {}
        reject(new Error(
          `Timed out connecting through chrome-cdp-live-daemon after ${timeoutMs}ms. ` +
          `Check if Chrome is showing an "Allow remote debugging" prompt.`
        ));
      }, timeoutMs);

      this.connectWaiter = (msg) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connectWaiter = null;
        if (msg.ok) resolve(msg);
        else reject(new Error(msg.error || 'Daemon failed to connect to Chrome'));
      };

      socket.setEncoding('utf8');
      socket.on('connect', () => {
        socket.write(JSON.stringify({ __daemon: 'connect', timeoutMs }) + '\n');
      });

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
          if (msg.__event) {
            for (const fn of [...this.eventListeners]) {
              fn(msg);
            }
            continue;
          }
          if (msg.__daemon) {
            if (msg.__ctrlId !== undefined) {
              const entry = this.pendingCtrl.get(msg.__ctrlId);
              if (entry) {
                this.pendingCtrl.delete(msg.__ctrlId);
                clearTimeout(entry.timer);
                entry.resolve(msg);
              }
              continue;
            }
            if (msg.__daemon === 'connect' && this.connectWaiter) {
              this.connectWaiter(msg);
              continue;
            }
            continue;
          }
          if (msg.id !== undefined) {
            const entry = this.pending.get(msg.id);
            if (!entry) continue;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.error) {
              const detail = msg.error.data ? ` (${msg.error.data})` : '';
              entry.reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}${detail}`));
            } else {
              entry.resolve(msg.result);
            }
          } else if (msg.method) {
            const set = this.listeners.get(msg.method);
            if (set) {
              for (const fn of [...set]) {
                fn(msg.params || {}, msg.sessionId);
              }
            }
          }
        }
      });

      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectWaiter = null;
          if (err && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) {
            err.daemonUnavailable = true;
          }
          reject(err);
        }
      });

      socket.on('close', () => {
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Daemon socket closed'));
        }
        this.pending.clear();
        for (const [, entry] of this.pendingCtrl) {
          clearTimeout(entry.timer);
          entry.reject(new Error('Daemon socket closed'));
        }
        this.pendingCtrl.clear();
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectWaiter = null;
          reject(new Error('Daemon socket closed before connect'));
        }
      });
    });
  }

  control(payload, timeoutMs = DEFAULT_TIMEOUT) {
    const ctrlId = this.nextCtrlId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCtrl.delete(ctrlId);
        reject(new Error(`Daemon control timed out after ${timeoutMs}ms: ${payload.__daemon}`));
      }, timeoutMs);
      this.pendingCtrl.set(ctrlId, { resolve, reject, timer });
      try {
        this.socket.write(JSON.stringify({ ...payload, __ctrlId: ctrlId }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pendingCtrl.delete(ctrlId);
        reject(err);
      }
    });
  }

  onEvent(fn) {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  on(method, fn) {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = DEFAULT_TIMEOUT) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.write(JSON.stringify(payload) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async attach(targetId) {
    const cached = this.sessions.get(targetId);
    if (cached) return cached;
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    this.sessions.set(targetId, sessionId);
    return sessionId;
  }

  close() {
    if (this.socket && !this.socket.destroyed) {
      try {
        this.socket.end();
        this.socket.unref?.();
      } catch {}
    }
  }
}

async function getPages(client, includeAll = false) {
  const { targetInfos } = await client.send('Target.getTargets');
  if (includeAll) return targetInfos;
  return targetInfos.filter((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
}

async function resolveTab(client, selector) {
  const pages = await getPages(client, false);
  if (pages.length === 0) {
    throw new Error('No open page tabs found in Chrome.');
  }
  if (selector === undefined || selector === null || selector === '' || selector === true) {
    return pages.find((p) => !p.url.startsWith('chrome://')) || pages[0];
  }
  const sel = String(selector);
  if (/^\d+$/.test(sel)) {
    const idx = Number(sel);
    if (idx >= 0 && idx < pages.length) return pages[idx];
  }
  const lower = sel.toLowerCase();
  const byId = pages.find((p) => p.targetId.toLowerCase().startsWith(lower));
  if (byId) return byId;
  const byUrlOrTitle = pages.find(
    (p) => (p.url || '').toLowerCase().includes(lower) || (p.title || '').toLowerCase().includes(lower)
  );
  if (byUrlOrTitle) return byUrlOrTitle;

  const list = pages.map((p, i) => `  [${i}] ${p.targetId.slice(0, 8)} | ${p.title || '(untitled)'} | ${p.url}`).join('\n');
  throw new Error(`No tab matching "${sel}". Available tabs:\n${list}`);
}

async function evalInSession(client, sessionId, expression, { awaitPromise = true, returnByValue = true, timeoutMs = DEFAULT_TIMEOUT } = {}) {
  const res = await client.send(
    'Runtime.evaluate',
    { expression, awaitPromise, returnByValue, userGesture: true },
    sessionId,
    timeoutMs
  );
  if (res.exceptionDetails) {
    const ex = res.exceptionDetails;
    const desc = ex.exception?.description || ex.text || 'JavaScript evaluation error';
    throw new Error(desc);
  }
  return res.result;
}

function buildElementLookupExpr(target, textMatch) {
  return `(() => {
    const target = ${JSON.stringify(target ?? '')};
    const textMatch = ${JSON.stringify(textMatch ?? '')};
    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    let el = null;
    if (/^@\\d+$/.test(target)) {
      const idx = Number(target.slice(1)) - 1;
      el = (window.__cdpRefs || [])[idx] || null;
      if (!el) return { error: 'Ref ' + target + ' not found. Run "chrome-cdp-live snapshot" first.' };
      if (!el.isConnected) return { error: 'Ref ' + target + ' is detached from the DOM. Re-run snapshot.' };
    } else if (textMatch && !target) {
      const needle = textMatch.toLowerCase();
      const candidates = [...document.querySelectorAll('a,button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[role="menuitem"],summary,label,h1,h2,h3,h4,li,span,div')];
      el = candidates.find((c) => isVisible(c) && (c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase() === needle)
        || candidates.find((c) => isVisible(c) && (c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase().includes(needle));
      if (!el) return { error: 'No visible element found matching text: ' + textMatch };
    } else if (target) {
      const nodes = [...document.querySelectorAll(target)];
      if (nodes.length === 0) return { error: 'No element matching selector: ' + target };
      if (textMatch) {
        const needle = textMatch.toLowerCase();
        el = nodes.find((n) => isVisible(n) && (n.innerText || n.textContent || n.value || n.getAttribute('aria-label') || '').toLowerCase().includes(needle));
        if (!el) return { error: 'No element matching selector "' + target + '" with text "' + textMatch + '"' };
      } else {
        el = nodes.find(isVisible) || nodes[0];
      }
    } else {
      return { error: 'Missing element target.' };
    }
    return { el };
  })()`;
}

async function resolveElementCenter(client, sessionId, target, textMatch, xy) {
  if (xy) {
    const parts = String(xy).split(',').map((s) => Number(s.trim()));
    if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --xy value "${xy}". Expected "x,y".`);
    }
    return { x: parts[0], y: parts[1], desc: `(${parts[0]}, ${parts[1]})` };
  }

  const expr = `(() => {
    const found = ${buildElementLookupExpr(target, textMatch)};
    if (found.error) return found;
    const el = found.el;
    const preRect = el.getBoundingClientRect();
    const inView = preRect.width > 0 && preRect.height > 0
      && preRect.top >= 0 && preRect.left >= 0
      && preRect.bottom <= window.innerHeight && preRect.right <= window.innerWidth;
    const buildResult = (r) => {
      if (r.width === 0 || r.height === 0) {
        return { error: 'Element has zero bounding box (hidden or collapsed).' };
      }
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        tag: el.tagName.toLowerCase(),
        text: (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 60),
      };
    };
    if (inView) {
      return buildResult(preRect);
    }
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    return new Promise((resolve) => setTimeout(() => {
      resolve(buildResult(el.getBoundingClientRect()));
    }, 50));
  })()`;

  const result = await evalInSession(client, sessionId, expr, { awaitPromise: true, returnByValue: true });
  const val = result.value;
  if (!val || val.error) {
    throw new Error(val?.error || 'Could not locate element.');
  }
  return {
    x: val.x,
    y: val.y,
    desc: `<${val.tag}>${val.text ? ` "${val.text}"` : ''} at (${Math.round(val.x)}, ${Math.round(val.y)})`,
  };
}

function parseKeyCombo(combo) {
  const parts = String(combo).split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('Empty key combo.');
  let modifiers = 0;
  let keyName = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === 'alt' || m === 'option') modifiers |= 1;
    else if (m === 'ctrl' || m === 'control') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command' || m === 'super') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
    else throw new Error(`Unknown modifier "${parts[i]}" in "${combo}".`);
  }

  const defKey = Object.keys(KEY_DEFS).find((k) => k.toLowerCase() === keyName.toLowerCase());
  if (defKey) {
    const def = KEY_DEFS[defKey];
    return {
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      text: modifiers === 0 || modifiers === 8 ? def.text : undefined,
      modifiers,
    };
  }

  if (keyName.length === 1) {
    const ch = keyName;
    const upper = ch.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(ch);
    const keyCode = (isLetter || isDigit) ? upper.charCodeAt(0) : ch.charCodeAt(0);
    const code = isLetter ? `Key${upper}` : (isDigit ? `Digit${ch}` : undefined);
    const hasNonShiftMod = (modifiers & (1 | 2 | 4)) !== 0;
    return {
      key: ch,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      text: hasNonShiftMod ? undefined : ch,
      modifiers,
    };
  }

  return { key: keyName, modifiers };
}

async function dispatchKey(client, sessionId, combo) {
  const spec = parseKeyCombo(combo);
  const type = spec.text ? 'keyDown' : 'rawKeyDown';
  const base = {
    key: spec.key,
    modifiers: spec.modifiers,
    ...(spec.code ? { code: spec.code } : {}),
    ...(spec.windowsVirtualKeyCode ? { windowsVirtualKeyCode: spec.windowsVirtualKeyCode } : {}),
    ...(spec.nativeVirtualKeyCode ? { nativeVirtualKeyCode: spec.nativeVirtualKeyCode } : {}),
  };
  await client.send('Input.dispatchKeyEvent', {
    type,
    ...base,
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {}),
  }, sessionId);
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, sessionId);
}

async function waitForLoad(client, sessionId, timeoutMs, { ignoreBlank = false } = {}) {
  const check = async () => {
    const res = await evalInSession(
      client,
      sessionId,
      '({ href: location.href, rs: document.readyState })',
      { awaitPromise: false, returnByValue: true }
    );
    const val = res.value;
    if (!val) return false;
    if (ignoreBlank && val.href === 'about:blank') return false;
    return val.rs === 'interactive' || val.rs === 'complete';
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await check()) return true;
    } catch {}
    await sleep(100);
  }
  return false;
}

async function waitForNavigationEvent(client, sessionId, timeoutMs, { ignoreBlank = false, mainFrameId = '', enablePoll = true } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let polling = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll) clearInterval(poll);
      offDom();
      offLoad();
      offStop();
      resolve(ok);
    };
    const checkReady = async () => {
      if (settled || polling) return;
      polling = true;
      try {
        const res = await evalInSession(
          client,
          sessionId,
          '({ href: location.href, rs: document.readyState })',
          { awaitPromise: false, returnByValue: true }
        );
        const val = res.value;
        if (val && (!ignoreBlank || val.href !== 'about:blank') && (val.rs === 'interactive' || val.rs === 'complete')) {
          finish(true);
        }
      } catch {
        // Navigation may swap execution contexts mid-poll; ignore and retry.
      } finally {
        polling = false;
      }
    };
    const offDom = client.on('Page.domContentEventFired', (_params, sid) => {
      if (sid === sessionId) finish(true);
    });
    const offLoad = client.on('Page.loadEventFired', (_params, sid) => {
      if (sid === sessionId) finish(true);
    });
    const offStop = client.on('Page.frameStoppedLoading', (params, sid) => {
      if (sid !== sessionId) return;
      if (mainFrameId && params?.frameId && params.frameId !== mainFrameId) return;
      checkReady();
    });
    const poll = enablePoll ? setInterval(checkReady, 100) : null;
    const timer = setTimeout(() => finish(false), timeoutMs);
  });
}

// --- Snapshot & Diff Helpers ---

async function collectSnapshot(client, sessionId, { rootSelector = '', max = 120, showAll = false } = {}) {
  const expr = `(() => {
    const root = ${JSON.stringify(rootSelector)} ? document.querySelector(${JSON.stringify(rootSelector)}) : document;
    if (!root) return { error: 'Root selector not found: ' + ${JSON.stringify(rootSelector)} };
    const query = ${JSON.stringify(showAll)}
      ? '*'
      : 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="combobox"],[role="tab"],[role="menuitem"],[contenteditable="true"],summary,[onclick]';
    const isVisible = (el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const nodes = [...root.querySelectorAll(query)].filter((el) => {
      if (!isVisible(el)) return false;
      if (${JSON.stringify(showAll)}) {
        const t = (el.childNodes.length === 1 && el.childNodes[0].nodeType === 3) ? el.textContent.trim() : '';
        return Boolean(t) || el.matches('a,button,input,textarea,select,img');
      }
      return true;
    });
    window.__cdpRefs = nodes.slice(0, ${JSON.stringify(max)});
    const items = window.__cdpRefs.map((el, i) => {
      const tag = el.tagName.toLowerCase();
      const attrs = [];
      const staticAttrs = [];
      const dynAttrs = [];
      const type = el.getAttribute('type');
      if (type) { attrs.push('type=' + type); staticAttrs.push('type=' + type); }
      const role = el.getAttribute('role');
      if (role) { attrs.push('role=' + role); staticAttrs.push('role=' + role); }
      const nameAttr = el.getAttribute('name');
      if (nameAttr && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
        attrs.push('name=' + nameAttr);
        staticAttrs.push('name=' + nameAttr);
      }
      const placeholder = el.getAttribute('placeholder');
      if (placeholder) {
        const p = 'placeholder=' + JSON.stringify(placeholder);
        attrs.push(p);
        staticAttrs.push(p);
      }
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        if (type === 'checkbox' || type === 'radio') {
          const st = el.checked ? 'checked' : 'unchecked';
          attrs.push(st);
          dynAttrs.push(st);
        } else if (el.value !== undefined && el.value !== '') {
          const v = 'value=' + JSON.stringify(String(el.value).slice(0, 60));
          attrs.push(v);
          dynAttrs.push(v);
        }
      }
      if (el.disabled) { attrs.push('disabled'); dynAttrs.push('disabled'); }
      const label = (el.getAttribute('aria-label') || (tag === 'input' || tag === 'textarea' ? '' : (el.innerText || el.textContent || '')) || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
      const href = tag === 'a' ? (el.getAttribute('href') || '').slice(0, 100) : '';
      return { ref: '@' + (i + 1), tag, label, attrs, staticAttrs, dynAttrs, href };
    });
    return { url: location.href, title: document.title, total: nodes.length, items };
  })()`;
  const res = await evalInSession(client, sessionId, expr);
  if (res.value?.error) throw new Error(res.value.error);
  return assignSnapshotSigs(res.value);
}

function assignSnapshotSigs(snap) {
  const counts = new Map();
  const items = snap.items.map((it) => {
    const base = `${it.tag}|${it.label}|${it.href}|${(it.staticAttrs || []).join(',')}`;
    const n = counts.get(base) || 0;
    counts.set(base, n + 1);
    return { ...it, sig: `${base}#${n}` };
  });
  return { ...snap, items };
}

function formatSnapshotItem(it) {
  const labelPart = it.label ? ` "${it.label}"` : '';
  const attrPart = it.attrs.length ? ` (${it.attrs.join(', ')})` : '';
  const hrefPart = it.href ? ` -> ${it.href}` : '';
  return `[${it.ref}] <${it.tag}>${labelPart}${attrPart}${hrefPart}`;
}

function formatFullSnapshot(snap, note = '') {
  const suffix = note ? ` [${note}]` : '';
  const lines = [`# ${snap.title || '(untitled)'} | ${snap.url} (${snap.items.length}/${snap.total} elements)${suffix}`];
  for (const it of snap.items) {
    lines.push(formatSnapshotItem(it));
  }
  if (snap.total > snap.items.length) {
    lines.push(`... (${snap.total - snap.items.length} more; use --max or --selector to refine)`);
  }
  return lines.join('\n');
}

function computeSnapshotDiff(prev, curr) {
  if (!prev) return { mode: 'full', reason: 'initial', snapshot: curr };
  if (prev.url !== curr.url) return { mode: 'full', reason: 'url changed', snapshot: curr };

  const prevMap = new Map(prev.items.map((it) => [it.sig, it]));
  const currMap = new Map(curr.items.map((it) => [it.sig, it]));

  const added = [];
  const changed = [];
  const removed = [];

  for (const it of curr.items) {
    const p = prevMap.get(it.sig);
    if (!p) {
      added.push(it);
    } else if ((p.dynAttrs || []).join('|') !== (it.dynAttrs || []).join('|')) {
      changed.push({ before: p, after: it });
    }
  }
  for (const p of prev.items) {
    if (!currMap.has(p.sig)) {
      removed.push(p);
    }
  }

  const denom = Math.max(prev.items.length, curr.items.length, 1);
  const churn = (added.length + removed.length + changed.length) / denom;
  if (churn > 0.5) {
    return { mode: 'full', reason: '>50% DOM changed', snapshot: curr };
  }

  return {
    mode: 'diff',
    url: curr.url,
    title: curr.title,
    total: curr.total,
    count: curr.items.length,
    added,
    changed,
    removed,
  };
}

function formatSnapshotDiff(diff) {
  if (diff.mode === 'full') {
    return formatFullSnapshot(diff.snapshot, `full: ${diff.reason}`);
  }
  if (!diff.added.length && !diff.changed.length && !diff.removed.length) {
    return `# Diff (${diff.count}/${diff.total} elements): no changes`;
  }
  const lines = [
    `# Diff (${diff.count}/${diff.total} elements): +${diff.added.length} ~${diff.changed.length} -${diff.removed.length}`,
  ];
  for (const it of diff.added) lines.push(`+ ${formatSnapshotItem(it)}`);
  for (const ch of diff.changed) {
    const bDyn = (ch.before.dynAttrs || []).join(', ') || 'none';
    const aDyn = (ch.after.dynAttrs || []).join(', ') || 'none';
    lines.push(`~ [${ch.after.ref}] <${ch.after.tag}>${ch.after.label ? ` "${ch.after.label}"` : ''} (${bDyn} -> ${aDyn})`);
  }
  for (const it of diff.removed) {
    lines.push(`- <${it.tag}>${it.label ? ` "${it.label}"` : ''}${it.href ? ` -> ${it.href}` : ''}`);
  }
  return lines.join('\n');
}

async function getCachedSnapshot(client, targetId, sessionId) {
  if (client.isDaemon) {
    try {
      const res = await client.control({ __daemon: 'snapshot_cache', op: 'get', targetId }, 3000);
      if (res.ok) return res.snapshot || null;
    } catch {}
  }
  try {
    const res = await evalInSession(client, sessionId, 'window.__cdpPrevSnapshot || null', { awaitPromise: false });
    return res.value || null;
  } catch {
    return null;
  }
}

async function setCachedSnapshot(client, targetId, sessionId, snap) {
  if (client.isDaemon) {
    try {
      await client.control({ __daemon: 'snapshot_cache', op: 'set', targetId, snapshot: snap }, 3000);
    } catch {}
  }
  try {
    await evalInSession(client, sessionId, `window.__cdpPrevSnapshot = ${JSON.stringify(snap)}; true`, { awaitPromise: false });
  } catch {}
}

function requireDaemon(client, feature) {
  if (!client.isDaemon) {
    throw new Error(`"${feature}" requires the persistent chrome-cdp-live-daemon (socket: ${DAEMON_SOCK}).`);
  }
}

async function ensureWatched(client, targetId, { overlay = false, frames = false } = {}) {
  requireDaemon(client, 'watch');
  const res = await client.control({ __daemon: 'watch', targetId, overlay, frames });
  if (!res.ok) throw new Error(res.error || 'Failed to watch tab');
  return res;
}

async function waitForNetworkIdle(client, targetId, quietMs, timeoutMs) {
  await ensureWatched(client, targetId);
  const sub = await client.control({ __daemon: 'subscribe', targetId });
  if (!sub.ok) throw new Error(sub.error || 'Failed to subscribe');
  let inflight = sub.inflight || 0;
  let idleTimer = null;

  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (idleTimer) clearTimeout(idleTimer);
      off();
      client.control({ __daemon: 'unsubscribe', targetId }, 2000).catch(() => {});
      if (err) reject(err);
      else resolve(val);
    };

    const scheduleIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (inflight === 0) {
        idleTimer = setTimeout(() => finish(null, { idle: true, quietMs }), quietMs);
      }
    };

    const off = client.onEvent((ev) => {
      if (ev.targetId !== targetId) return;
      if (ev.__event === 'network') {
        inflight = ev.inflight ?? inflight;
        scheduleIdle();
      } else if (ev.__event === 'detached' || ev.__event === 'unwatched') {
        finish(new Error(`Tab ${targetId.slice(0, 8)} detached while waiting for network idle.`));
      }
    });

    const deadlineTimer = setTimeout(() => {
      finish(new Error(`Timed out after ${timeoutMs}ms waiting for network idle (inflight=${inflight}).`));
    }, timeoutMs);

    scheduleIdle();
  });
}

async function appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs) {
  if (client.isDaemon) {
    try { await ensureWatched(client, targetId, { overlay: false }); } catch {}
  }
  const settleMs = flags.settle !== undefined ? Number(flags.settle) : 150;
  if (flags['wait-idle'] && client.isDaemon) {
    try {
      await waitForNetworkIdle(client, targetId, settleMs, flags.timeout ? Number(flags.timeout) : DEFAULT_TIMEOUT);
    } catch {}
  } else if (settleMs > 0) {
    await sleep(settleMs);
  }

  const prev = await getCachedSnapshot(client, targetId, sessionId);
  const curr = await collectSnapshot(client, sessionId, {
    rootSelector: flags.selector || '',
    max: flags.max ? Number(flags.max) : 120,
    showAll: Boolean(flags.all),
  });
  await setCachedSnapshot(client, targetId, sessionId, curr);
  const diff = computeSnapshotDiff(prev, curr);

  const errorLines = [];
  if (client.isDaemon) {
    try {
      const evRes = await client.control({ __daemon: 'events', targetId, kind: 'all', sinceTs: beforeTs }, 3000);
      if (evRes.ok) {
        for (const e of evRes.console || []) {
          if (e.type === 'error' || e.type === 'exception') {
            errorLines.push(`! console ${formatConsoleLine(e)}`);
          }
        }
        for (const r of evRes.network || []) {
          if (r.error || (r.status !== null && r.status >= 400)) {
            errorLines.push(`! net ${formatNetworkLine(r)}`);
          }
        }
      }
    } catch {}
  }

  const sections = [baseText, formatSnapshotDiff(diff)];
  if (errorLines.length) {
    sections.push(`# Errors (${errorLines.length})\n${errorLines.join('\n')}`);
  }
  if (flags.json) {
    return {
      output: {
        action: baseText,
        diff,
        errors: errorLines,
      },
    };
  }
  return { text: sections.join('\n') };
}

async function maybeShowOverlayCursor(client, sessionId, x, y, pulse) {
  try {
    await overlayCursor(client, sessionId, x, y, pulse, 2000);
  } catch {}
}

function makeUsage() {
  return `chrome-cdp-live — zero-dependency, event-driven Chrome DevTools Protocol CLI

Usage:
  chrome-cdp-live [global flags] <command> [args...]

Global flags:
  -t, --tab <sel>      Target tab by index, targetId prefix, or URL/title substring
      --timeout <ms>   Command timeout in ms (default: ${DEFAULT_TIMEOUT})
      --json           Output JSON where applicable
  -h, --help           Show this help

Realtime commands (daemon):
  watch [--overlay] [--frames]       Start live raw HTTP/WS/console/nav watcher (overlay & frames/workers opt-in)
  unwatch                            Stop watching tab
  watchers                           List active watched tabs and buffer counts
  events [console|network|nav|ws|all] [--since <ms>] [--filter <s>] [--status <p>] [--type <csv>] [--limit <n>] [--full] [--clear]
                                     Instant raw read of buffered events (0ms wait; 1000-req buffer, nothing hidden by default)
  req <seq|requestId> [--no-body] [--curl] [--max <n>] [--json]
                                     Full raw request/response (incl. Cookie, Set-Cookie, initiator, postData, cached body)
  tail [console|network|nav|ws|all] [--duration <ms>] [--filter <s>]
                                     Stream live browser events as they happen
  overlay status "<text>" [--state idle|watching|acting|paused]
  overlay annotate --xy x,y [--width w] [--height h] --label "<t>" [--color #hex] [--ttl ms]
  overlay highlight <@ref|selector> [--label "<t>"] [--color #hex] [--ttl ms]
  overlay clear [--destroy]
  resume                             Clear user preemption pause on tab

Local decision-model commands (Ollama /v1/systemone, 0 cloud tokens):
  decide [--goal "<g>" | <g>] [--act] [--diff] [--settle <ms>] [--selector <css>] [--max <n>] [--model <m>] [--ollama <url>]
                                     Pick (and optionally click) the best @ref from snapshot
  triage-net [--goal "<g>" | <g>] [--top 15] [--threshold 0.4] [--since <ms>] [--filter <s>] [--status <p>] [--type <csv>] [--model <m>] [--ollama <url>]
                                     Score buffered raw network requests locally by relevance
  check "<question>" [--selector <css>] [--max 4000] [--model <m>] [--ollama <url>]
                                     Fast yes/no (noul) check on current page text

Commands:
  version                            Show Chrome product & CDP protocol version
  tabs | ls [--all]                  List open page tabs (or all targets)
  open <url> [--wait]                Open a new tab
  focus [tab]                        Bring tab to front
  close [tab]                        Close tab
  nav | goto <url> [--no-wait] [--diff] [--settle <ms>]
                                     Navigate current tab
  back | forward                     Navigate history
  reload [--ignore-cache]            Reload current tab
  wait <selector|ms> [--text <sub>]  Wait for ms or selector (optionally text)
  wait --network-idle [quietMs]      Wait until inflight requests settle
  wait --response <substr> [--status <prefix>] [--since <ms>]
  wait --url <substr>                Wait until tab URL matches
  wait --console <substr>            Wait until matching console message arrives
  text [selector] [--max <n>]        Extract visible innerText (default max 12000)
  html [selector] [--max <n>]        Extract outerHTML (default max 12000)
  snapshot | elements [--selector <css>] [--max <n>] [--all] [--diff]
                                     List interactive elements (or diff vs last snapshot)
  ax [--max <n>]                     Compact accessibility tree
  eval <js|-> [--stdin]              Evaluate JS (supports promises)
  click <target> [--text <m>] [--xy x,y] [--button left|right|middle] [--double] [--diff] [--settle <ms>]
  hover <target> [--text <m>] [--xy x,y]
  type <target> <text> [--clear] [--keys] [--enter] [--diff] [--settle <ms>]
  key <combo> [--diff] [--settle <ms>]
  scroll <up|down|top|bottom|px|target>
  select <target> <valueOrLabel> [--diff] [--settle <ms>]
  upload <target> <file...>          Set files on <input type="file">
  screenshot | shot [path] [--full] [--selector <css>] [--format png|jpeg] [--quality <n>]
  pdf <path>                         Save page as PDF
  console [--duration <ms>] [--reload]
  network [--duration <ms>] [--reload] [--filter <s>] [--status <prefix>] [--bodies]
  cookies [get|set|delete|clear] [--all] [--domain <d>] [--name <n>] [--value <v>] [--url <u>]
  storage [local|session] [get|set|remove|clear] [key] [value]
  emulate [--width <n>] [--height <n>] [--dpr <n>] [--mobile] [--ua <s>] [--reset]
  cdp <Method> [jsonParams|-] [--browser] [--stdin]
                                     Raw CDP command escape hatch
  daemon [status|reconnect]          Check or reset the persistent daemon
  batch [file]                       Run JSON array of commands (stops on preemption)

Env:
  CHROME_CDP_LIVE_SOCKET Unix socket path (default ~/.local/state/chrome-cdp-live/daemon.sock)
  CHROME_CDP_SOCKET      Legacy alias for CHROME_CDP_LIVE_SOCKET
  OLLAMA_HOST            Ollama endpoint for decide/triage-net/check (default ${DEFAULT_OLLAMA_HOST})
  CHROME_CDP_DECIDE_MODEL Default decision model (default ${DEFAULT_DECIDE_MODEL})
  CHROME_CDP_DIRECT      Set to 1 to bypass the persistent daemon
  CHROME_CDP_URL         Direct ws:// URL override
  CHROME_CDP_PORT        Use http://127.0.0.1:<port>/json/version
  CHROME_USER_DATA_DIR   Custom Chrome profile dir containing DevToolsActivePort`;
}

async function runCommand(ctx, cmd, args, flags) {
  const { client } = ctx;
  const timeoutMs = flags.timeout ? Number(flags.timeout) : DEFAULT_TIMEOUT;

  const needSession = async (explicitTab) => {
    const tabSel = explicitTab !== undefined ? explicitTab : flags.tab;
    if (!tabSel && ctx.currentTargetId && !flags.tab) {
      const sessionId = await client.attach(ctx.currentTargetId);
      return { targetId: ctx.currentTargetId, sessionId };
    }
    const target = await resolveTab(client, tabSel);
    ctx.currentTargetId = target.targetId;
    const sessionId = await client.attach(target.targetId);
    return { targetId: target.targetId, target, sessionId };
  };

  switch (cmd) {
    case 'watch': {
      const target = await resolveTab(client, flags.tab);
      ctx.currentTargetId = target.targetId;
      const res = await ensureWatched(client, target.targetId, {
        overlay: Boolean(flags.overlay),
        frames: Boolean(flags.frames),
      });
      if (flags.json) return { output: res };
      const modes = [];
      if (res.overlayEnabled) modes.push('overlay on');
      if (res.framesEnabled) modes.push('frames/workers on');
      const modeStr = modes.length ? ` (${modes.join(', ')})` : '';
      return {
        text: `Watching ${target.targetId.slice(0, 8)} | ${target.title || target.url}${modeStr}${res.alreadyWatching ? ' [already active]' : ''}`,
      };
    }

    case 'unwatch': {
      requireDaemon(client, 'unwatch');
      const target = await resolveTab(client, flags.tab);
      const res = await client.control({ __daemon: 'unwatch', targetId: target.targetId });
      if (!res.ok) throw new Error(res.error || 'Failed to unwatch tab');
      if (flags.json) return { output: res };
      return { text: res.wasWatching ? `Unwatched ${target.targetId.slice(0, 8)}` : `Tab ${target.targetId.slice(0, 8)} was not being watched` };
    }

    case 'watchers': {
      requireDaemon(client, 'watchers');
      const res = await client.control({ __daemon: 'watchers' });
      if (!res.ok) throw new Error(res.error || 'Failed to list watchers');
      if (flags.json) return { output: res.watchers };
      if (!res.watchers.length) return { text: '(no watched tabs)' };
      const lines = res.watchers.map((w) => {
        const pre = w.preempted ? ` PAUSED(${w.preempted.reason})` : '';
        const ov = w.overlayEnabled ? ' overlay' : '';
        const fr = w.framesEnabled ? ` frames(${w.childTargets || 0})` : '';
        const ca = w.cachedBodies > 0 ? ` cached=${w.cachedBodies}(${w.cachedBodyKB || 0}KB)` : '';
        return `${w.targetId.slice(0, 8)} | console=${w.consoleCount} net=${w.networkCount} inflight=${w.inflightCount} ws=${w.wsCount || 0} nav=${w.navCount} subs=${w.subscribers}${ov}${fr}${ca}${pre}`;
      });
      return { text: lines.join('\n') };
    }

    case 'events': {
      requireDaemon(client, 'events');
      const kind = (args[0] || 'all').toLowerCase();
      if (!['all', 'console', 'network', 'nav', 'ws'].includes(kind)) {
        throw new Error('Usage: chrome-cdp-live events [console|network|nav|ws|all] [--since <ms>] [--filter <s>] [--status <prefix>] [--type <csv>] [--limit <n>] [--full] [--clear]');
      }
      const target = await resolveTab(client, flags.tab);
      const resourceTypes = flags.type ? String(flags.type).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const limit = flags.limit ? Number(flags.limit) : 0;
      const res = await client.control({
        __daemon: 'events',
        targetId: target.targetId,
        kind,
        sinceTs: flags.since ? Number(flags.since) : 0,
        filter: flags.filter || '',
        status: flags.status || '',
        resourceTypes,
        full: Boolean(flags.full),
        clear: Boolean(flags.clear),
        limit,
      });
      if (!res.ok) throw new Error(res.error || 'Failed to read events');
      if (flags.json) return { output: res };
      const lines = [];
      for (const e of res.console || []) lines.push(formatConsoleLine(e));
      for (const r of res.network || []) {
        if (flags.full) {
          lines.push(formatRequestDetail({ ...r, body: undefined, bodyError: 'use "chrome-cdp-live req <seq>" for response body' }, 0));
        } else {
          lines.push(formatNetworkLine(r));
        }
      }
      for (const n of res.nav || []) lines.push(formatNavLine(n));
      for (const w of res.ws || []) lines.push(formatWsLine(w));
      if (!lines.length) return { text: `(no buffered ${kind} events; inflight=${res.inflight})` };
      if (limit > 0 && res.totalNetwork > (res.network || []).length) {
        lines.push(`... (showing last ${res.network.length} of ${res.totalNetwork} buffered network requests; omit --limit for all)`);
      }
      return { text: lines.join(flags.full ? '\n\n' : '\n') };
    }

    case 'req': {
      requireDaemon(client, 'req');
      const ref = args[0];
      if (!ref) throw new Error('Usage: chrome-cdp-live req <seq|requestId> [--no-body] [--curl] [--max <chars>] [--json]');
      const target = await resolveTab(client, flags.tab);
      const res = await client.control({
        __daemon: 'req',
        targetId: target.targetId,
        ref,
        fetchBody: !flags['no-body'] && !flags.curl,
        fetchPostData: true,
      }, timeoutMs);
      if (!res.ok) throw new Error(res.error || 'Failed to load request detail');
      if (flags.json) return { output: res.request };
      if (flags.curl) return { text: formatCurl(res.request) };
      const maxChars = flags.max ? Number(flags.max) : 0;
      return { text: formatRequestDetail(res.request, maxChars) };
    }

    case 'tail': {
      requireDaemon(client, 'tail');
      const kind = (args[0] || 'all').toLowerCase();
      if (!['all', 'console', 'network', 'nav', 'ws'].includes(kind)) {
        throw new Error('Usage: chrome-cdp-live tail [console|network|nav|ws|all] [--duration <ms>] [--filter <s>]');
      }
      const target = await resolveTab(client, flags.tab);
      const filter = flags.filter ? String(flags.filter).toLowerCase() : '';
      const duration = flags.duration ? Number(flags.duration) : 0;
      await ensureWatched(client, target.targetId);
      const sub = await client.control({ __daemon: 'subscribe', targetId: target.targetId });
      if (!sub.ok) throw new Error(sub.error || 'Failed to subscribe');

      await new Promise((resolve) => {
        let timer = null;
        const done = () => {
          if (timer) clearTimeout(timer);
          off();
          process.off('SIGINT', done);
          client.control({ __daemon: 'unsubscribe', targetId: target.targetId }, 1500).catch(() => {});
          resolve();
        };
        const off = client.onEvent((ev) => {
          if (ev.targetId !== target.targetId) return;
          if (ev.__event === 'preempt') {
            console.log(`[preempt] reason=${ev.reason}`);
            return;
          }
          if (ev.__event === 'detached' || ev.__event === 'unwatched') {
            console.log(`[${ev.__event}] ${target.targetId.slice(0, 8)}`);
            done();
            return;
          }
          if (kind !== 'all' && ev.__event !== kind) return;
          let line = '';
          if (ev.__event === 'console') {
            if (filter && !String(ev.entry.text).toLowerCase().includes(filter)) return;
            line = formatConsoleLine(ev.entry);
          } else if (ev.__event === 'network') {
            if (ev.phase !== 'response' && ev.phase !== 'failed') return;
            if (filter && !String(ev.entry.url).toLowerCase().includes(filter)) return;
            line = formatNetworkLine(ev.entry);
          } else if (ev.__event === 'nav') {
            if (filter && !String(ev.entry.url).toLowerCase().includes(filter)) return;
            line = formatNavLine(ev.entry);
          } else if (ev.__event === 'ws') {
            if (filter && !String(ev.entry.url).toLowerCase().includes(filter) && !String(ev.entry.payload || '').toLowerCase().includes(filter)) return;
            line = formatWsLine(ev.entry);
          }
          if (line) console.log(flags.json ? JSON.stringify(ev) : line);
        });
        process.on('SIGINT', done);
        if (duration > 0) timer = setTimeout(done, duration);
      });
      return { text: undefined };
    }

    case 'overlay': {
      const sub = (args[0] || '').toLowerCase();
      const { sessionId } = await needSession();
      if (sub === 'status') {
        const text = args.slice(1).join(' ');
        if (!text) throw new Error('Usage: chrome-cdp-live overlay status "<text>" [--state idle|watching|acting|paused]');
        await overlayStatus(client, sessionId, text, flags.state || 'idle', timeoutMs);
        return { text: `Overlay status set: "${text}" (${flags.state || 'idle'})` };
      }
      if (sub === 'annotate') {
        if (!flags.xy) throw new Error('Usage: chrome-cdp-live overlay annotate --xy x,y [--width w] [--height h] --label "<text>" [--color #hex] [--ttl ms]');
        const [x, y] = String(flags.xy).split(',').map((n) => Number(n.trim()));
        if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`Invalid --xy "${flags.xy}".`);
        const opts = {
          x,
          y,
          width: flags.width ? Number(flags.width) : 0,
          height: flags.height ? Number(flags.height) : 0,
          label: flags.label || '',
          color: flags.color || '#38bdf8',
          ttlMs: flags.ttl ? Number(flags.ttl) : 0,
        };
        await overlayAnnotate(client, sessionId, opts, timeoutMs);
        return { text: `Annotated (${x}, ${y})${opts.label ? ` "${opts.label}"` : ''}` };
      }
      if (sub === 'highlight') {
        const target = args[1];
        if (!target && !flags.text) throw new Error('Usage: chrome-cdp-live overlay highlight <@ref|selector> [--label "<text>"] [--color #hex] [--ttl ms]');
        const targetExpr = buildElementLookupExpr(target, flags.text);
        const rect = await overlayHighlight(client, sessionId, targetExpr, {
          label: flags.label || '',
          color: flags.color || '#38bdf8',
          ttlMs: flags.ttl ? Number(flags.ttl) : 0,
        }, timeoutMs);
        return { text: `Highlighted ${target || flags.text} (${Math.round(rect.width)}x${Math.round(rect.height)})` };
      }
      if (sub === 'clear') {
        await overlayClear(client, sessionId, Boolean(flags.destroy), timeoutMs);
        return { text: flags.destroy ? 'Overlay destroyed.' : 'Overlay cleared.' };
      }
      throw new Error('Usage: chrome-cdp-live overlay <status|annotate|highlight|clear> ...');
    }

    case 'resume': {
      const target = await resolveTab(client, flags.tab);
      if (client.isDaemon) {
        await client.control({ __daemon: 'preempt_clear', targetId: target.targetId });
      }
      try {
        const sessionId = await client.attach(target.targetId);
        await evalInSession(client, sessionId, `window.__cdpPreempted = null; if (window.__cdpOverlay) window.__cdpOverlay.setStatus('Watching', 'watching'); true`, { awaitPromise: false });
      } catch {}
      return { text: `Resumed ${target.targetId.slice(0, 8)}` };
    }

    case 'decide': {
      const goal = flags.goal ? String(flags.goal) : args.join(' ').trim();
      if (!goal) throw new Error('Usage: chrome-cdp-live decide --goal "<goal>" [--act] [--diff] [--settle <ms>] [--model <m>] [--ollama <url>]');
      const { targetId, sessionId } = await needSession();
      if (client.isDaemon) {
        try { await ensureWatched(client, targetId, { overlay: false }); } catch {}
      }
      const snap = await collectSnapshot(client, sessionId, {
        rootSelector: flags.selector || '',
        max: flags.max ? Number(flags.max) : 120,
        showAll: Boolean(flags.all),
      });
      await setCachedSnapshot(client, targetId, sessionId, snap);
      const decision = await decideElement({
        snapshot: snap,
        goal,
        host: flags.ollama || DEFAULT_OLLAMA_HOST,
        model: flags.model || DEFAULT_DECIDE_MODEL,
        timeoutMs,
      });
      const pct = Math.round((decision.confidence || 0) * 100);
      const itemText = decision.item ? formatSnapshotItem(decision.item) : '(no matching element)';
      const summary = `Decision: ${decision.ref} (${pct}%, ${decision.latencyMs}ms, ${decision.passes} pass${decision.passes === 1 ? '' : 'es'}) — ${itemText}`;

      if (flags.act && decision.ref !== 'none') {
        const beforeTs = Date.now();
        const pt = await resolveElementCenter(client, sessionId, decision.ref, '', undefined);
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, sessionId, timeoutMs);
        await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
        await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
        await maybeShowOverlayCursor(client, sessionId, pt.x, pt.y, true);
        const baseText = `${summary}\nClicked ${pt.desc}`;
        if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
        if (flags.json) return { output: { ...decision, clicked: pt.desc } };
        return { text: baseText };
      }
      if (flags.json) return { output: decision };
      return { text: summary };
    }

    case 'triage-net': {
      requireDaemon(client, 'triage-net');
      const goal = flags.goal ? String(flags.goal) : args.join(' ').trim();
      if (!goal) throw new Error('Usage: chrome-cdp-live triage-net --goal "<goal>" [--top 15] [--threshold 0.4] [--filter <s>] [--status <p>] [--type <csv>]');
      const target = await resolveTab(client, flags.tab);
      const resourceTypes = flags.type ? String(flags.type).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const evRes = await client.control({
        __daemon: 'events',
        targetId: target.targetId,
        kind: 'network',
        sinceTs: flags.since ? Number(flags.since) : 0,
        filter: flags.filter || '',
        status: flags.status || '',
        resourceTypes,
      });
      if (!evRes.ok) throw new Error(evRes.error || 'Failed to read buffered network events');
      const result = await triageNetwork({
        requests: evRes.network || [],
        goal,
        host: flags.ollama || DEFAULT_OLLAMA_HOST,
        model: flags.model || DEFAULT_DECIDE_MODEL,
        threshold: flags.threshold !== undefined ? Number(flags.threshold) : 0.4,
        top: flags.top ? Number(flags.top) : 15,
        timeoutMs,
      });
      if (flags.json) return { output: result };
      if (!result.scored.length) return { text: '(no buffered network requests to triage)' };
      const lines = result.scored.map((s) => `[${s.score.toFixed(2)}] ${formatNetworkLine(s.request)}`);
      lines.push(`# Scored ${result.totalEvaluated} request(s) in ${result.latencyMs}ms (${result.passes} pass${result.passes === 1 ? '' : 'es'}) via ${result.model}`);
      return { text: lines.join('\n') };
    }

    case 'check': {
      const question = flags.goal ? String(flags.goal) : args.join(' ').trim();
      if (!question) throw new Error('Usage: chrome-cdp-live check "<yes/no question>" [--selector <css>] [--max 4000] [--model <m>] [--ollama <url>]');
      const selector = flags.selector || 'body';
      const max = flags.max ? Number(flags.max) : 4000;
      const { sessionId } = await needSession();
      const info = await evalInSession(client, sessionId, `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'No element matching selector: ' + ${JSON.stringify(selector)} };
        const raw = (el.innerText ?? el.textContent ?? '').replace(/\\n{3,}/g, '\\n\\n').trim();
        return { title: document.title, url: location.href, text: raw.slice(0, ${JSON.stringify(max)}) };
      })()`);
      if (info.value?.error) throw new Error(info.value.error);
      const res = await checkPage({
        title: info.value.title,
        url: info.value.url,
        text: info.value.text,
        question,
        host: flags.ollama || DEFAULT_OLLAMA_HOST,
        model: flags.model || DEFAULT_DECIDE_MODEL,
        timeoutMs,
      });
      if (flags.json) return { output: res };
      return { text: `${res.yes ? 'YES' : 'NO'} (${res.score.toFixed(2)}, ${res.latencyMs}ms via ${res.model})` };
    }

    case 'version': {
      const v = await client.send('Browser.getVersion', {}, undefined, timeoutMs);
      if (flags.json) return { output: v };
      return { text: `${v.product} | CDP ${v.protocolVersion}\n${v.userAgent}` };
    }

    case 'tabs':
    case 'ls': {
      const targets = await getPages(client, Boolean(flags.all));
      if (flags.json) return { output: targets };
      if (targets.length === 0) return { text: '(no targets found)' };
      const lines = targets.map((t, i) => {
        const typeTag = flags.all ? ` (${t.type})` : '';
        return `[${i}] ${t.targetId.slice(0, 8)}${typeTag} | ${t.title || '(untitled)'} | ${t.url}`;
      });
      return { text: lines.join('\n') };
    }

    case 'open': {
      const url = args[0] || 'about:blank';
      const { targetId } = await client.send('Target.createTarget', { url }, undefined, timeoutMs);
      ctx.currentTargetId = targetId;
      if (flags.wait) {
        const sessionId = await client.attach(targetId);
        await client.send('Page.enable', {}, sessionId, timeoutMs);
        await waitForLoad(client, sessionId, timeoutMs, { ignoreBlank: url !== 'about:blank' });
      }
      if (flags.json) return { output: { targetId, url } };
      return { text: `${targetId}\n${url}` };
    }

    case 'focus': {
      const target = await resolveTab(client, args[0] ?? flags.tab);
      await client.send('Target.activateTarget', { targetId: target.targetId }, undefined, timeoutMs);
      ctx.currentTargetId = target.targetId;
      return { text: `Focused ${target.targetId.slice(0, 8)} | ${target.title || target.url}` };
    }

    case 'close': {
      const target = await resolveTab(client, args[0] ?? flags.tab);
      await client.send('Target.closeTarget', { targetId: target.targetId }, undefined, timeoutMs);
      if (ctx.currentTargetId === target.targetId) ctx.currentTargetId = null;
      return { text: `Closed ${target.targetId.slice(0, 8)} | ${target.title || target.url}` };
    }

    case 'nav':
    case 'goto': {
      const url = args[0];
      if (!url) throw new Error(`Usage: chrome-cdp-live ${cmd} <url>`);
      const beforeTs = Date.now();
      const { targetId, sessionId } = await needSession();
      await client.send('Page.enable', {}, sessionId, timeoutMs);
      let navEventSeen = false;
      const offDom = client.on('Page.domContentEventFired', (_params, sid) => {
        if (sid === sessionId) navEventSeen = true;
      });
      const offLoad = client.on('Page.loadEventFired', (_params, sid) => {
        if (sid === sessionId) navEventSeen = true;
      });
      try {
        const res = await client.send('Page.navigate', { url }, sessionId, timeoutMs);
        if (res.errorText) throw new Error(`Navigation failed: ${res.errorText}`);
        const mainFrameId = res.frameId || '';
        if (!flags['no-wait'] && res.loaderId && !navEventSeen) {
          await waitForNavigationEvent(client, sessionId, timeoutMs, {
            ignoreBlank: url !== 'about:blank',
            mainFrameId,
          });
        }
        const info = await evalInSession(client, sessionId, '({ title: document.title, url: location.href })');
        const baseText = `${info.value.title || '(untitled)'} | ${info.value.url}`;
        if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
        if (flags.json) return { output: info.value };
        return { text: baseText };
      } finally {
        offDom();
        offLoad();
      }
    }

    case 'back':
    case 'forward': {
      const { sessionId } = await needSession();
      const hist = await client.send('Page.getNavigationHistory', {}, sessionId, timeoutMs);
      const nextIdx = hist.currentIndex + (cmd === 'back' ? -1 : 1);
      if (nextIdx < 0 || nextIdx >= hist.entries.length) {
        return { text: `No ${cmd} history entry available.` };
      }
      await client.send('Page.navigateToHistoryEntry', { entryId: hist.entries[nextIdx].id }, sessionId, timeoutMs);
      await waitForLoad(client, sessionId, Math.min(timeoutMs, 8000));
      const entry = hist.entries[nextIdx];
      return { text: `${entry.title || '(untitled)'} | ${entry.url}` };
    }

    case 'reload': {
      const { sessionId } = await needSession();
      await client.send('Page.enable', {}, sessionId, timeoutMs);
      let navEventSeen = false;
      const offDom = client.on('Page.domContentEventFired', (_params, sid) => {
        if (sid === sessionId) navEventSeen = true;
      });
      const offLoad = client.on('Page.loadEventFired', (_params, sid) => {
        if (sid === sessionId) navEventSeen = true;
      });
      try {
        await client.send('Page.reload', { ignoreCache: Boolean(flags['ignore-cache']) }, sessionId, timeoutMs);
        if (!flags['no-wait'] && !navEventSeen) {
          await waitForNavigationEvent(client, sessionId, timeoutMs, {
            ignoreBlank: false,
            enablePoll: false,
          });
        }
        return { text: 'Reloaded.' };
      } finally {
        offDom();
        offLoad();
      }
    }

    case 'wait': {
      if (flags['network-idle'] !== undefined) {
        const quietMs = flags['network-idle'] === true ? 250 : Number(flags['network-idle']);
        const target = await resolveTab(client, flags.tab);
        const res = await waitForNetworkIdle(client, target.targetId, quietMs, timeoutMs);
        return flags.json ? { output: res } : { text: `Network idle (${quietMs}ms quiet).` };
      }

      if (flags.response) {
        const needle = String(flags.response).toLowerCase();
        const statusPrefix = flags.status ? String(flags.status) : '';
        const sinceTs = flags.since ? Number(flags.since) : 0;
        const target = await resolveTab(client, flags.tab);
        await ensureWatched(client, target.targetId);
        // Check already-buffered events first
        const evBuf = await client.control({
          __daemon: 'events',
          targetId: target.targetId,
          kind: 'network',
          sinceTs,
          filter: needle,
          status: statusPrefix,
        });
        const existing = (evBuf.network || []).find((r) => r.status !== null || r.error);
        if (existing) {
          return flags.json ? { output: existing } : { text: formatNetworkLine(existing) };
        }
        const sub = await client.control({ __daemon: 'subscribe', targetId: target.targetId });
        if (!sub.ok) throw new Error(sub.error || 'Failed to subscribe');
        const matched = await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            off();
            client.control({ __daemon: 'unsubscribe', targetId: target.targetId }, 1500).catch(() => {});
            if (err) reject(err);
            else resolve(val);
          };
          const off = client.onEvent((ev) => {
            if (ev.targetId !== target.targetId || ev.__event !== 'network') return;
            if (ev.phase !== 'response' && ev.phase !== 'failed') return;
            const r = ev.entry;
            if (!String(r.url).toLowerCase().includes(needle)) return;
            if (statusPrefix && !String(r.status ?? '').startsWith(statusPrefix)) return;
            finish(null, r);
          });
          const timer = setTimeout(() => finish(new Error(`Timed out after ${timeoutMs}ms waiting for response "${flags.response}"`)), timeoutMs);
        });
        return flags.json ? { output: matched } : { text: formatNetworkLine(matched) };
      }

      if (flags.url) {
        const needle = String(flags.url).toLowerCase();
        const target = await resolveTab(client, flags.tab);
        const sessionId = await client.attach(target.targetId);
        const cur = await evalInSession(client, sessionId, 'location.href', { awaitPromise: false });
        if (String(cur.value || '').toLowerCase().includes(needle)) {
          return { text: `Matched URL ${cur.value}` };
        }
        await ensureWatched(client, target.targetId);
        const sub = await client.control({ __daemon: 'subscribe', targetId: target.targetId });
        if (!sub.ok) throw new Error(sub.error || 'Failed to subscribe');
        const matchedUrl = await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            off();
            client.control({ __daemon: 'unsubscribe', targetId: target.targetId }, 1500).catch(() => {});
            if (err) reject(err);
            else resolve(val);
          };
          const off = client.onEvent((ev) => {
            if (ev.targetId !== target.targetId || ev.__event !== 'nav') return;
            if (ev.entry.url && ev.entry.url.toLowerCase().includes(needle)) {
              finish(null, ev.entry.url);
            }
          });
          const timer = setTimeout(() => finish(new Error(`Timed out after ${timeoutMs}ms waiting for URL "${flags.url}"`)), timeoutMs);
        });
        return { text: `Matched URL ${matchedUrl}` };
      }

      if (flags.console) {
        const needle = String(flags.console).toLowerCase();
        const sinceTs = flags.since ? Number(flags.since) : 0;
        const target = await resolveTab(client, flags.tab);
        await ensureWatched(client, target.targetId);
        const evBuf = await client.control({
          __daemon: 'events',
          targetId: target.targetId,
          kind: 'console',
          sinceTs,
          filter: needle,
        });
        const existing = (evBuf.console || [])[0];
        if (existing) {
          return flags.json ? { output: existing } : { text: formatConsoleLine(existing) };
        }
        const sub = await client.control({ __daemon: 'subscribe', targetId: target.targetId });
        if (!sub.ok) throw new Error(sub.error || 'Failed to subscribe');
        const matched = await new Promise((resolve, reject) => {
          let settled = false;
          const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            off();
            client.control({ __daemon: 'unsubscribe', targetId: target.targetId }, 1500).catch(() => {});
            if (err) reject(err);
            else resolve(val);
          };
          const off = client.onEvent((ev) => {
            if (ev.targetId !== target.targetId || ev.__event !== 'console') return;
            if (String(ev.entry.text).toLowerCase().includes(needle)) {
              finish(null, ev.entry);
            }
          });
          const timer = setTimeout(() => finish(new Error(`Timed out after ${timeoutMs}ms waiting for console "${flags.console}"`)), timeoutMs);
        });
        return flags.json ? { output: matched } : { text: formatConsoleLine(matched) };
      }

      const target = args[0];
      if (!target) throw new Error('Usage: chrome-cdp-live wait <selector|ms> [--text <sub>] | --network-idle [ms] | --response <substr> | --url <substr> | --console <substr>');
      if (/^\d+$/.test(target)) {
        const ms = Number(target);
        await sleep(ms);
        return { text: `Waited ${ms}ms.` };
      }
      const { sessionId } = await needSession();
      const textMatch = flags.text ? String(flags.text) : '';
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const expr = `(() => {
          const nodes = [...document.querySelectorAll(${JSON.stringify(target)})];
          if (!nodes.length) return false;
          const needle = ${JSON.stringify(textMatch.toLowerCase())};
          if (!needle) return true;
          return nodes.some((n) => (n.innerText || n.textContent || '').toLowerCase().includes(needle));
        })()`;
        const res = await evalInSession(client, sessionId, expr, { awaitPromise: false, returnByValue: true });
        if (res.value) return { text: `Matched ${target}${textMatch ? ` ("${textMatch}")` : ''}.` };
        await sleep(100);
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for "${target}"${textMatch ? ` with text "${textMatch}"` : ''}.`);
    }

    case 'text': {
      const selector = args[0] || 'body';
      const max = flags.max ? Number(flags.max) : 12000;
      const { sessionId } = await needSession();
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'No element matching selector: ' + ${JSON.stringify(selector)} };
        const raw = (el.innerText ?? el.textContent ?? '').replace(/\\n{3,}/g, '\\n\\n').trim();
        return { text: raw };
      })()`;
      const res = await evalInSession(client, sessionId, expr);
      if (res.value?.error) throw new Error(res.value.error);
      const out = truncateText(res.value.text, max);
      return flags.json ? { output: { text: out, totalLength: res.value.text.length } } : { text: out };
    }

    case 'html': {
      const selector = args[0] || 'html';
      const max = flags.max ? Number(flags.max) : 12000;
      const { sessionId } = await needSession();
      const expr = `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { error: 'No element matching selector: ' + ${JSON.stringify(selector)} };
        return { html: el.outerHTML };
      })()`;
      const res = await evalInSession(client, sessionId, expr);
      if (res.value?.error) throw new Error(res.value.error);
      const out = truncateText(res.value.html, max);
      return flags.json ? { output: { html: out, totalLength: res.value.html.length } } : { text: out };
    }

    case 'snapshot':
    case 'elements': {
      const { targetId, sessionId } = await needSession();
      if (client.isDaemon) {
        try { await ensureWatched(client, targetId, { overlay: false }); } catch {}
      }
      const prev = flags.diff ? await getCachedSnapshot(client, targetId, sessionId) : null;
      const curr = await collectSnapshot(client, sessionId, {
        rootSelector: flags.selector || '',
        max: flags.max ? Number(flags.max) : 120,
        showAll: Boolean(flags.all),
      });
      await setCachedSnapshot(client, targetId, sessionId, curr);
      if (flags.diff) {
        const diff = computeSnapshotDiff(prev, curr);
        return flags.json ? { output: diff } : { text: formatSnapshotDiff(diff) };
      }
      if (flags.json) return { output: curr };
      return { text: formatFullSnapshot(curr) };
    }

    case 'ax': {
      const max = flags.max ? Number(flags.max) : 150;
      const { sessionId } = await needSession();
      await client.send('Accessibility.enable', {}, sessionId, timeoutMs);
      const { nodes } = await client.send('Accessibility.getFullAXTree', {}, sessionId, timeoutMs);
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const out = [];
      const visit = (node, depth) => {
        if (!node || out.length >= max) return;
        const role = node.role?.value || '';
        const name = node.name?.value || '';
        const val = node.value?.value;
        const skip = node.ignored || ((role === 'none' || role === 'generic' || role === 'InlineTextBox' || role === 'StaticText') && !name);
        let nextDepth = depth;
        if (!skip) {
          const indent = '  '.repeat(Math.min(depth, 10));
          const namePart = name ? ` "${String(name).replace(/\s+/g, ' ').slice(0, 80)}"` : '';
          const valPart = (val !== undefined && val !== '') ? ` [${String(val).slice(0, 60)}]` : '';
          out.push(`${indent}${role}${namePart}${valPart}`);
          nextDepth = depth + 1;
        }
        for (const cid of node.childIds || []) {
          visit(byId.get(cid), nextDepth);
        }
      };
      if (nodes.length > 0) visit(nodes[0], 0);
      if (flags.json) return { output: out };
      return { text: out.join('\n') };
    }

    case 'eval': {
      let expr;
      if (flags.stdin || args[0] === '-') {
        expr = await readStdin();
      } else {
        expr = args.join(' ');
      }
      if (!expr.trim()) throw new Error('Usage: chrome-cdp-live eval <js|-> [--stdin]');
      const { sessionId } = await needSession();
      try {
        const res = await evalInSession(client, sessionId, expr, { awaitPromise: true, returnByValue: true, timeoutMs });
        return flags.json ? { output: res.value } : { text: formatEvalValue(res.value) };
      } catch (err) {
        if (err.message.includes('Object reference chain is too long') || err.message.includes('couldn\'t be serialized')) {
          const res = await evalInSession(client, sessionId, expr, { awaitPromise: true, returnByValue: false, timeoutMs });
          return { text: res.description || res.type || String(res.value) };
        }
        throw err;
      }
    }

    case 'click': {
      const target = args[0];
      if (!target && !flags.text && !flags.xy) {
        throw new Error('Usage: chrome-cdp-live click <@ref|selector> [--text <match>] [--xy x,y] [--button left|right|middle] [--double] [--diff] [--settle <ms>]');
      }
      const button = flags.button || 'left';
      const beforeTs = Date.now();
      const { targetId, sessionId } = await needSession();
      const pt = await resolveElementCenter(client, sessionId, target, flags.text, flags.xy);
      const clickCount = flags.double ? 2 : 1;
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, sessionId, timeoutMs);
      for (let i = 1; i <= clickCount; i++) {
        await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button, clickCount: i }, sessionId, timeoutMs);
        await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button, clickCount: i }, sessionId, timeoutMs);
      }
      await maybeShowOverlayCursor(client, sessionId, pt.x, pt.y, true);
      const baseText = `Clicked ${pt.desc}`;
      if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
      return { text: baseText };
    }

    case 'hover': {
      const target = args[0];
      if (!target && !flags.text && !flags.xy) {
        throw new Error('Usage: chrome-cdp-live hover <@ref|selector> [--text <match>] [--xy x,y]');
      }
      const { sessionId } = await needSession();
      const pt = await resolveElementCenter(client, sessionId, target, flags.text, flags.xy);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, sessionId, timeoutMs);
      await maybeShowOverlayCursor(client, sessionId, pt.x, pt.y, false);
      return { text: `Hovered ${pt.desc}` };
    }

    case 'type': {
      const target = args[0];
      const text = args.slice(1).join(' ');
      if (!target || args.length < 2) {
        throw new Error('Usage: chrome-cdp-live type <@ref|selector> <text> [--clear] [--keys] [--enter] [--diff] [--settle <ms>]');
      }
      const beforeTs = Date.now();
      const { targetId, sessionId } = await needSession();
      const pt = await resolveElementCenter(client, sessionId, target, flags.text, undefined);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y }, sessionId, timeoutMs);
      await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
      await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sessionId, timeoutMs);
      await maybeShowOverlayCursor(client, sessionId, pt.x, pt.y, true);
      await evalInSession(client, sessionId, `(() => {
        const found = ${buildElementLookupExpr(target, flags.text)};
        if (found.el && found.el.focus) found.el.focus();
      })()`);
      if (flags.clear) {
        await dispatchKey(client, sessionId, 'Control+a');
        await dispatchKey(client, sessionId, 'Backspace');
        await evalInSession(client, sessionId, `(() => {
          const found = ${buildElementLookupExpr(target, flags.text)};
          if (found.el && 'value' in found.el) {
            found.el.value = '';
            found.el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()`);
      }
      if (flags.keys) {
        for (const ch of text) {
          if (ch === '\n') await dispatchKey(client, sessionId, 'Enter');
          else await dispatchKey(client, sessionId, ch);
        }
      } else {
        await client.send('Input.insertText', { text }, sessionId, timeoutMs);
      }
      if (flags.enter) {
        await dispatchKey(client, sessionId, 'Enter');
      }
      const baseText = `Typed ${text.length} char(s) into ${pt.desc}${flags.enter ? ' + Enter' : ''}`;
      if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
      return { text: baseText };
    }

    case 'key': {
      const combo = args[0];
      if (!combo) throw new Error('Usage: chrome-cdp-live key <combo> (e.g. Enter, Control+a, ArrowDown)');
      const beforeTs = Date.now();
      const { targetId, sessionId } = await needSession();
      await dispatchKey(client, sessionId, combo);
      const baseText = `Sent key ${combo}`;
      if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
      return { text: baseText };
    }

    case 'scroll': {
      const what = args[0] || 'down';
      const { sessionId } = await needSession();
      let expr;
      if (what === 'up') {
        expr = `window.scrollBy(0, -Math.round(window.innerHeight * 0.8)); ({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight })`;
      } else if (what === 'down') {
        expr = `window.scrollBy(0, Math.round(window.innerHeight * 0.8)); ({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight })`;
      } else if (what === 'top') {
        expr = `window.scrollTo(0, 0); ({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight })`;
      } else if (what === 'bottom') {
        expr = `window.scrollTo(0, document.documentElement.scrollHeight); ({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight })`;
      } else if (/^-?\d+$/.test(what)) {
        expr = `window.scrollBy(0, ${Number(what)}); ({ y: Math.round(window.scrollY), h: document.documentElement.scrollHeight })`;
      } else {
        expr = `(() => {
          const found = ${buildElementLookupExpr(what, '')};
          if (found.error) return found;
          found.el.scrollIntoView({ block: 'center', behavior: 'instant' });
          return { y: Math.round(window.scrollY), h: document.documentElement.scrollHeight };
        })()`;
      }
      const res = await evalInSession(client, sessionId, expr);
      if (res.value?.error) throw new Error(res.value.error);
      return { text: `scrollY=${res.value.y} / ${res.value.h}` };
    }

    case 'select': {
      const [target, val] = args;
      if (!target || val === undefined) throw new Error('Usage: chrome-cdp-live select <@ref|selector> <valueOrLabel>');
      const beforeTs = Date.now();
      const { targetId, sessionId } = await needSession();
      const expr = `(() => {
        const found = ${buildElementLookupExpr(target, '')};
        if (found.error) return found;
        const el = found.el;
        if (el.tagName.toLowerCase() !== 'select') return { error: 'Target element is not a <select>.' };
        const want = ${JSON.stringify(String(val))};
        const opt = [...el.options].find((o) => o.value === want)
          || [...el.options].find((o) => o.text.trim() === want)
          || [...el.options].find((o) => o.text.trim().toLowerCase() === want.toLowerCase());
        if (!opt) return { error: 'No option matching "' + want + '". Available: ' + [...el.options].map((o) => o.value + ' (' + o.text.trim() + ')').join(', ') };
        el.value = opt.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { value: opt.value, text: opt.text.trim() };
      })()`;
      const res = await evalInSession(client, sessionId, expr);
      if (res.value?.error) throw new Error(res.value.error);
      const baseText = `Selected "${res.value.text}" (value=${res.value.value})`;
      if (flags.diff) return appendDiffReceipt(client, targetId, sessionId, baseText, flags, beforeTs);
      return { text: baseText };
    }

    case 'upload': {
      const target = args[0];
      const files = args.slice(1).map((f) => path.resolve(f));
      if (!target || files.length === 0) throw new Error('Usage: chrome-cdp-live upload <@ref|selector> <file...>');
      for (const f of files) {
        if (!fs.existsSync(f)) throw new Error(`File not found: ${f}`);
      }
      const { sessionId } = await needSession();
      await client.send('DOM.enable', {}, sessionId, timeoutMs);
      const expr = `(() => {
        const found = ${buildElementLookupExpr(target, '')};
        if (found.error) throw new Error(found.error);
        return found.el;
      })()`;
      const res = await evalInSession(client, sessionId, expr, { returnByValue: false });
      if (!res.objectId) throw new Error('Could not resolve file input objectId.');
      await client.send('DOM.setFileInputFiles', { objectId: res.objectId, files }, sessionId, timeoutMs);
      return { text: `Uploaded ${files.length} file(s) to ${target}` };
    }

    case 'screenshot':
    case 'shot': {
      const format = (flags.format || 'png').toLowerCase();
      if (format !== 'png' && format !== 'jpeg') throw new Error('Format must be png or jpeg.');
      const ext = format === 'jpeg' ? 'jpg' : 'png';
      const outPath = path.resolve(args[0] || path.join('/tmp', `chrome-cdp-${Date.now()}.${ext}`));
      const { sessionId } = await needSession();
      const params = { format };
      if (format === 'jpeg' && flags.quality) params.quality = Number(flags.quality);
      if (flags.full) {
        params.captureBeyondViewport = true;
        const metrics = await client.send('Page.getLayoutMetrics', {}, sessionId, timeoutMs);
        const contentSize = metrics.cssContentSize || metrics.contentSize;
        if (contentSize) {
          params.clip = { x: 0, y: 0, width: Math.ceil(contentSize.width), height: Math.ceil(contentSize.height), scale: 1 };
        }
      } else if (flags.selector) {
        const res = await evalInSession(client, sessionId, `(() => {
          const el = document.querySelector(${JSON.stringify(flags.selector)});
          if (!el) return { error: 'Selector not found: ' + ${JSON.stringify(flags.selector)} };
          el.scrollIntoView({ block: 'center', behavior: 'instant' });
          const r = el.getBoundingClientRect();
          return { x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height, scale: 1 };
        })()`);
        if (res.value?.error) throw new Error(res.value.error);
        params.clip = res.value;
        params.captureBeyondViewport = true;
      }
      const { data } = await client.send('Page.captureScreenshot', params, sessionId, timeoutMs);
      fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
      return { text: outPath };
    }

    case 'pdf': {
      const outPath = path.resolve(args[0] || path.join('/tmp', `chrome-cdp-${Date.now()}.pdf`));
      const { sessionId } = await needSession();
      const { data } = await client.send('Page.printToPDF', { printBackground: true }, sessionId, timeoutMs);
      fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
      return { text: outPath };
    }

    case 'console': {
      const duration = flags.duration ? Number(flags.duration) : 3000;
      const { sessionId } = await needSession();
      const entries = [];
      const offConsole = client.on('Runtime.consoleAPICalled', (p, sid) => {
        if (sid !== sessionId) return;
        const msg = (p.args || []).map((a) => a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : (a.description || a.type)).join(' ');
        entries.push({ type: p.type, text: msg });
      });
      const offExc = client.on('Runtime.exceptionThrown', (p, sid) => {
        if (sid !== sessionId) return;
        const ex = p.exceptionDetails;
        entries.push({ type: 'exception', text: ex.exception?.description || ex.text || 'uncaught exception' });
      });
      const offLog = client.on('Log.entryAdded', (p, sid) => {
        if (sid !== sessionId) return;
        entries.push({ type: p.entry.level, text: `${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ''}` });
      });
      try {
        await client.send('Runtime.enable', {}, sessionId, timeoutMs);
        await client.send('Log.enable', {}, sessionId, timeoutMs);
        if (flags.reload) {
          await client.send('Page.reload', {}, sessionId, timeoutMs);
        }
        await sleep(duration);
      } finally {
        offConsole();
        offExc();
        offLog();
      }
      if (flags.json) return { output: entries };
      if (!entries.length) return { text: `(no console messages in ${duration}ms)` };
      return { text: entries.map((e) => `[${e.type}] ${e.text}`).join('\n') };
    }

    case 'network': {
      const duration = flags.duration ? Number(flags.duration) : 3000;
      const filter = flags.filter ? String(flags.filter).toLowerCase() : '';
      const statusPrefix = flags.status ? String(flags.status) : '';
      const { sessionId } = await needSession();
      const reqs = new Map();
      const order = [];
      const offReq = client.on('Network.requestWillBeSent', (p, sid) => {
        if (sid !== sessionId) return;
        const rec = { id: p.requestId, method: p.request.method, url: p.request.url, status: null, mime: '', size: 0, error: null };
        reqs.set(p.requestId, rec);
        order.push(rec);
      });
      const offRes = client.on('Network.responseReceived', (p, sid) => {
        if (sid !== sessionId) return;
        const rec = reqs.get(p.requestId);
        if (rec) {
          rec.status = p.response.status;
          rec.mime = p.response.mimeType || '';
        }
      });
      const offFin = client.on('Network.loadingFinished', (p, sid) => {
        if (sid !== sessionId) return;
        const rec = reqs.get(p.requestId);
        if (rec) rec.size = p.encodedDataLength || 0;
      });
      const offFail = client.on('Network.loadingFailed', (p, sid) => {
        if (sid !== sessionId) return;
        const rec = reqs.get(p.requestId);
        if (rec) rec.error = p.errorText || 'failed';
      });
      try {
        await client.send('Network.enable', {}, sessionId, timeoutMs);
        if (flags.reload) {
          await client.send('Page.reload', {}, sessionId, timeoutMs);
        }
        await sleep(duration);
      } finally {
        offReq();
        offRes();
        offFin();
        offFail();
      }
      const filtered = order.filter((r) => {
        if (filter && !r.url.toLowerCase().includes(filter)) return false;
        if (statusPrefix && !String(r.status ?? '').startsWith(statusPrefix)) return false;
        return true;
      });
      if (flags.bodies) {
        for (const r of filtered) {
          if (r.status !== null && !r.error) {
            try {
              const bodyRes = await client.send('Network.getResponseBody', { requestId: r.id }, sessionId, 4000);
              const text = bodyRes.base64Encoded ? `[base64, ${bodyRes.body.length} chars]` : truncateText(bodyRes.body, 2000);
              r.body = text;
            } catch {}
          }
        }
      }
      if (flags.json) return { output: filtered };
      if (!filtered.length) return { text: `(no matching network requests in ${duration}ms)` };
      return {
        text: filtered.map((r) => {
          let line = formatNetworkLine(r);
          if (r.body) line += `\n  body: ${r.body.replace(/\n/g, '\n  ')}`;
          return line;
        }).join('\n'),
      };
    }

    case 'cookies': {
      const sub = args[0] || 'get';
      if (sub === 'get') {
        let cookies;
        if (flags.all) {
          ({ cookies } = await client.send('Storage.getCookies', {}, undefined, timeoutMs));
        } else {
          const { sessionId } = await needSession();
          const params = flags.url ? { urls: [flags.url] } : {};
          ({ cookies } = await client.send('Network.getCookies', params, sessionId, timeoutMs));
        }
        if (flags.domain) cookies = cookies.filter((c) => c.domain.includes(flags.domain));
        if (flags.name) cookies = cookies.filter((c) => c.name === flags.name);
        if (flags.json) return { output: cookies };
        if (!cookies.length) return { text: '(no cookies)' };
        return { text: cookies.map((c) => `${c.domain}${c.path} | ${c.name}=${c.value}`).join('\n') };
      }
      const { sessionId } = await needSession();
      if (sub === 'set') {
        if (!flags.name || flags.value === undefined) {
          throw new Error('Usage: chrome-cdp-live cookies set --name <n> --value <v> [--url <u>] [--domain <d>]');
        }
        const params = { name: flags.name, value: String(flags.value) };
        if (flags.url) params.url = flags.url;
        else if (flags.domain) params.domain = flags.domain;
        else {
          const res = await evalInSession(client, sessionId, 'location.href');
          params.url = res.value;
        }
        const { success } = await client.send('Network.setCookie', params, sessionId, timeoutMs);
        if (!success) throw new Error('Chrome rejected the cookie.');
        return { text: `Set cookie ${flags.name}.` };
      }
      if (sub === 'delete') {
        if (!flags.name) throw new Error('Usage: chrome-cdp-live cookies delete --name <n> [--domain <d>] [--url <u>]');
        const params = { name: flags.name };
        if (flags.domain) params.domain = flags.domain;
        if (flags.url) params.url = flags.url;
        await client.send('Network.deleteCookies', params, sessionId, timeoutMs);
        return { text: `Deleted cookie ${flags.name}.` };
      }
      if (sub === 'clear') {
        await client.send('Network.clearBrowserCookies', {}, sessionId, timeoutMs);
        return { text: 'Cleared browser cookies.' };
      }
      throw new Error(`Unknown cookies subcommand "${sub}". Use get|set|delete|clear.`);
    }

    case 'storage': {
      const kind = (args[0] || 'local').toLowerCase();
      if (kind !== 'local' && kind !== 'session') {
        throw new Error('Usage: chrome-cdp-live storage [local|session] [get|set|remove|clear] [key] [value]');
      }
      const store = kind === 'local' ? 'localStorage' : 'sessionStorage';
      const op = args[1] || 'get';
      const key = args[2];
      const val = args[3];
      const { sessionId } = await needSession();
      if (op === 'get') {
        const expr = key !== undefined
          ? `${store}.getItem(${JSON.stringify(key)})`
          : `Object.fromEntries(Array.from({ length: ${store}.length }, (_, i) => { const k = ${store}.key(i); return [k, ${store}.getItem(k)]; }))`;
        const res = await evalInSession(client, sessionId, expr);
        return flags.json ? { output: res.value } : { text: formatEvalValue(res.value) };
      }
      if (op === 'set') {
        if (key === undefined || val === undefined) throw new Error('Usage: chrome-cdp-live storage <local|session> set <key> <value>');
        await evalInSession(client, sessionId, `${store}.setItem(${JSON.stringify(key)}, ${JSON.stringify(val)})`);
        return { text: `Set ${store}.${key}` };
      }
      if (op === 'remove' || op === 'delete') {
        if (key === undefined) throw new Error('Usage: chrome-cdp-live storage <local|session> remove <key>');
        await evalInSession(client, sessionId, `${store}.removeItem(${JSON.stringify(key)})`);
        return { text: `Removed ${store}.${key}` };
      }
      if (op === 'clear') {
        await evalInSession(client, sessionId, `${store}.clear()`);
        return { text: `Cleared ${store}` };
      }
      throw new Error(`Unknown storage op "${op}". Use get|set|remove|clear.`);
    }

    case 'emulate': {
      const { sessionId } = await needSession();
      if (flags.reset) {
        await client.send('Emulation.clearDeviceMetricsOverride', {}, sessionId, timeoutMs);
        await client.send('Emulation.setUserAgentOverride', { userAgent: '' }, sessionId, timeoutMs);
        return { text: 'Cleared device/UA overrides.' };
      }
      const actions = [];
      if (flags.width || flags.height || flags.dpr || flags.mobile) {
        const width = flags.width ? Number(flags.width) : 1280;
        const height = flags.height ? Number(flags.height) : 720;
        const deviceScaleFactor = flags.dpr ? Number(flags.dpr) : 1;
        const mobile = Boolean(flags.mobile);
        await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile }, sessionId, timeoutMs);
        actions.push(`viewport ${width}x${height} @${deviceScaleFactor}x${mobile ? ' (mobile)' : ''}`);
      }
      if (flags.ua) {
        await client.send('Emulation.setUserAgentOverride', { userAgent: String(flags.ua) }, sessionId, timeoutMs);
        actions.push('custom UA');
      }
      if (!actions.length) throw new Error('Specify --width/--height/--dpr/--mobile/--ua or --reset.');
      return { text: `Applied ${actions.join(', ')}` };
    }

    case 'cdp': {
      const method = args[0];
      if (!method) throw new Error('Usage: chrome-cdp-live cdp <Method> [jsonParams|-] [--browser] [--stdin]');
      let rawParams = '';
      if (flags.stdin || args[1] === '-') {
        rawParams = await readStdin();
      } else if (args[1] !== undefined) {
        rawParams = args.slice(1).join(' ');
      }
      const params = rawParams.trim() ? JSON.parse(rawParams) : {};
      const sessionId = flags.browser ? undefined : (await needSession()).sessionId;
      const result = await client.send(method, params, sessionId, timeoutMs);
      return { output: result };
    }

    case 'batch': {
      const file = args[0];
      const raw = file && file !== '-' ? fs.readFileSync(path.resolve(file), 'utf8') : await readStdin();
      const steps = JSON.parse(raw);
      if (!Array.isArray(steps)) throw new Error('Batch input must be a JSON array.');
      const results = [];
      for (const step of steps) {
        if (client.isDaemon && (ctx.currentTargetId || flags.tab || step.tab)) {
          try {
            const targetId = (step.tab !== undefined || flags.tab !== undefined)
              ? (await resolveTab(client, step.tab ?? flags.tab)).targetId
              : ctx.currentTargetId;
            if (targetId) {
              const pRes = await client.control({ __daemon: 'preempt_status', targetId }, 2000);
              if (pRes.ok && pRes.preempted) {
                return { output: { stopped: true, reason: pRes.preempted.reason, ts: pRes.preempted.ts, results } };
              }
            }
          } catch {}
        }
        if (step.cdp) {
          const stepFlags = { ...flags, ...(step.flags || {}) };
          const sessionId = stepFlags.browser ? undefined : (await needSession(step.tab)).sessionId;
          const res = await client.send(step.cdp, step.params || {}, sessionId, stepFlags.timeout ? Number(stepFlags.timeout) : timeoutMs);
          results.push({ cdp: step.cdp, ok: true, result: res });
        } else if (step.cmd) {
          const stepFlags = { ...flags, ...(step.flags || {}) };
          if (step.tab !== undefined) stepFlags.tab = step.tab;
          const stepArgs = (step.args || []).map((a) => String(a));
          const res = await runCommand(ctx, step.cmd, stepArgs, stepFlags);
          results.push({ cmd: step.cmd, ok: true, result: res.output !== undefined ? res.output : res.text });
        } else {
          throw new Error(`Invalid batch step: ${JSON.stringify(step)}`);
        }
      }
      return { output: results };
    }

    default:
      throw new Error(`Unknown command "${cmd}". Run "chrome-cdp-live --help" for usage.`);
  }
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const args = positionals.slice(1);

  if (!cmd || cmd === 'help' || flags.help) {
    console.log(makeUsage());
    return;
  }

  if (cmd === 'daemon') {
    const sub = args[0] || 'status';
    if (sub !== 'status' && sub !== 'reconnect') {
      throw new Error(`Unknown daemon subcommand "${sub}". Use status|reconnect.`);
    }
    try {
      const res = await daemonRequest(DAEMON_SOCK, { __daemon: sub });
      console.log(JSON.stringify(res, null, 2));
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ECONNREFUSED')) {
        console.log(JSON.stringify({ ok: false, running: false, socket: DAEMON_SOCK, error: 'Daemon is not running' }, null, 2));
        process.exit(1);
      }
      throw err;
    }
    return;
  }

  const connectTimeout = flags.timeout ? Math.min(Number(flags.timeout), 60000) : CONNECT_TIMEOUT;
  const directForced = Boolean(process.env.CHROME_CDP_URL || process.env.CHROME_CDP_PORT || process.env.CHROME_CDP_DIRECT === '1');
  let client = null;

  if (!directForced && fs.existsSync(DAEMON_SOCK)) {
    const daemonClient = new DaemonCDPClient(DAEMON_SOCK);
    try {
      await daemonClient.connect(connectTimeout);
      client = daemonClient;
    } catch (err) {
      daemonClient.close();
      if (!err || !err.daemonUnavailable) throw err;
    }
  }

  if (!client) {
    const wsUrl = await resolveWsUrl();
    client = new CDPClient(wsUrl);
    await client.connect(connectTimeout);
  }

  try {
    const ctx = { client, currentTargetId: null };
    const res = await runCommand(ctx, cmd, args, flags);
    if (res.output !== undefined) {
      console.log(JSON.stringify(res.output, null, 2));
    } else if (res.text !== undefined) {
      console.log(res.text);
    }
  } finally {
    client.close();
  }
}

main().catch((err) => {
  console.error(`chrome-cdp-live error: ${err.message || err}`);
  process.exit(1);
});
