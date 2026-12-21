/**
 * chrome-cdp-overlay: Isolated Shadow-DOM visual overlay and hardware preemption
 * detector for Chrome DevTools Protocol sessions (zero video/audio, zero tokens).
 */

export const OVERLAY_BOOTSTRAP_SCRIPT = `(() => {
  if (window.__cdpOverlay && document.getElementById('__chrome_cdp_overlay_root')) {
    return true;
  }

  const STATE_COLORS = {
    idle: '#94a3b8',
    watching: '#22c55e',
    acting: '#38bdf8',
    paused: '#f59e0b',
  };

  let state = 'idle';
  let lastEscTs = 0;
  const activeTimers = new Set();

  const existing = document.getElementById('__chrome_cdp_overlay_root');
  if (existing) existing.remove();

  const host = document.createElement('div');
  host.id = '__chrome_cdp_overlay_root';
  host.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';

  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = \`
    * { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    .layer { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
    .pill {
      position: fixed;
      top: 12px;
      right: 12px;
      display: none;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.88);
      color: #f8fafc;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid rgba(148, 163, 184, 0.28);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
      backdrop-filter: blur(8px);
      pointer-events: auto;
      user-select: none;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #94a3b8;
      flex-shrink: 0;
    }
    .stop-btn {
      margin-left: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid rgba(248, 113, 113, 0.55);
      background: rgba(239, 68, 68, 0.18);
      color: #fecaca;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .stop-btn:hover { background: rgba(239, 68, 68, 0.35); color: #ffffff; }
    .cursor {
      position: fixed;
      width: 14px;
      height: 14px;
      margin-left: -7px;
      margin-top: -7px;
      border-radius: 50%;
      background: rgba(56, 189, 248, 0.85);
      border: 2px solid #ffffff;
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
      transition: transform 90ms ease-out, opacity 200ms ease;
      opacity: 0;
      pointer-events: none;
    }
    .ripple {
      position: fixed;
      width: 12px;
      height: 12px;
      margin-left: -6px;
      margin-top: -6px;
      border-radius: 50%;
      border: 2px solid #38bdf8;
      pointer-events: none;
      animation: cdp-ripple 480ms ease-out forwards;
    }
    @keyframes cdp-ripple {
      0% { transform: scale(1); opacity: 0.95; }
      100% { transform: scale(4.2); opacity: 0; }
    }
    .box {
      position: fixed;
      border: 2px solid #38bdf8;
      border-radius: 6px;
      background: rgba(56, 189, 248, 0.10);
      box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.45);
      pointer-events: none;
    }
    .circle {
      position: fixed;
      width: 36px;
      height: 36px;
      margin-left: -18px;
      margin-top: -18px;
      border: 3px solid #38bdf8;
      border-radius: 50%;
      background: rgba(56, 189, 248, 0.14);
      box-shadow: 0 0 0 1px rgba(15, 23, 42, 0.45);
      pointer-events: none;
    }
    .label {
      position: fixed;
      padding: 3px 8px;
      border-radius: 6px;
      background: rgba(15, 23, 42, 0.92);
      color: #f8fafc;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid #38bdf8;
      white-space: nowrap;
      max-width: 280px;
      overflow: hidden;
      text-overflow: ellipsis;
      box-shadow: 0 2px 10px rgba(0, 0, 0, 0.4);
      pointer-events: none;
    }
  \`;

  const layer = document.createElement('div');
  layer.className = 'layer';

  const annotations = document.createElement('div');
  annotations.className = 'layer';

  const cursor = document.createElement('div');
  cursor.className = 'cursor';

  const pill = document.createElement('div');
  pill.className = 'pill';
  const dot = document.createElement('span');
  dot.className = 'dot';
  const pillText = document.createElement('span');
  pillText.textContent = 'Watching';
  const stopBtn = document.createElement('button');
  stopBtn.className = 'stop-btn';
  stopBtn.type = 'button';
  stopBtn.textContent = 'Stop';
  pill.append(dot, pillText, stopBtn);

  layer.append(annotations, cursor, pill);
  shadow.append(style, layer);

  const mount = () => {
    const parent = document.documentElement || document.body;
    if (parent && !host.isConnected) parent.appendChild(host);
  };
  mount();
  if (!host.isConnected) {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  }

  function setStatus(text, nextState = 'idle') {
    mount();
    state = nextState || 'idle';
    pill.style.display = 'inline-flex';
    dot.style.background = STATE_COLORS[state] || STATE_COLORS.idle;
    pillText.textContent = String(text || state);
  }

  function notifyPreempt(reason) {
    const ts = Date.now();
    window.__cdpPreempted = { reason, ts };
    setStatus('Paused (' + reason + ')', 'paused');
    if (typeof window.__cdpNotify === 'function') {
      try {
        window.__cdpNotify(JSON.stringify({ type: 'preempt', reason, ts }));
      } catch {}
    }
  }

  stopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    notifyPreempt('stop_button');
  });

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      const now = Date.now();
      if (now - lastEscTs <= 600) {
        lastEscTs = 0;
        notifyPreempt('double_esc');
      } else {
        lastEscTs = now;
      }
    }
  };

  const onMouseMove = (e) => {
    if (!e.isTrusted || state !== 'acting') return;
    const pt = window.__cdpLastAgentPt;
    const now = Date.now();
    if (pt && now - pt.ts <= 250) {
      const dist = Math.hypot(e.clientX - pt.x, e.clientY - pt.y);
      if (dist <= 18) return;
    }
    notifyPreempt('mouse_move');
  };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('mousemove', onMouseMove, true);

  function showCursor(x, y, pulse = false) {
    mount();
    cursor.style.opacity = '1';
    cursor.style.transform = \`translate3d(\${x}px, \${y}px, 0)\`;
    if (pulse) {
      const r = document.createElement('div');
      r.className = 'ripple';
      r.style.left = x + 'px';
      r.style.top = y + 'px';
      annotations.appendChild(r);
      const t = setTimeout(() => { r.remove(); activeTimers.delete(t); }, 520);
      activeTimers.add(t);
    }
  }

  function annotate({ x = 0, y = 0, width = 0, height = 0, label = '', color = '#38bdf8', ttlMs = 0 } = {}) {
    mount();
    const els = [];
    const col = String(color || '#38bdf8');
    if (width > 0 && height > 0) {
      const box = document.createElement('div');
      box.className = 'box';
      box.style.left = Math.round(x) + 'px';
      box.style.top = Math.round(y) + 'px';
      box.style.width = Math.round(width) + 'px';
      box.style.height = Math.round(height) + 'px';
      box.style.borderColor = col;
      box.style.background = col + '1a';
      annotations.appendChild(box);
      els.push(box);
    } else {
      const circ = document.createElement('div');
      circ.className = 'circle';
      circ.style.left = Math.round(x) + 'px';
      circ.style.top = Math.round(y) + 'px';
      circ.style.borderColor = col;
      circ.style.background = col + '22';
      annotations.appendChild(circ);
      els.push(circ);
    }
    if (label) {
      const lbl = document.createElement('div');
      lbl.className = 'label';
      lbl.style.borderColor = col;
      lbl.textContent = String(label);
      const top = Math.max(8, Math.round(y - (height > 0 ? 26 : 42)));
      const left = Math.max(8, Math.min(Math.round(x), Math.max(8, window.innerWidth - 220)));
      lbl.style.top = top + 'px';
      lbl.style.left = left + 'px';
      annotations.appendChild(lbl);
      els.push(lbl);
    }
    if (ttlMs > 0) {
      const t = setTimeout(() => {
        for (const el of els) el.remove();
        activeTimers.delete(t);
      }, ttlMs);
      activeTimers.add(t);
    }
    return els.length;
  }

  function highlightElement(el, label = '', color = '#38bdf8', ttlMs = 0) {
    if (!el || !el.getBoundingClientRect) return { error: 'Element not found' };
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return { error: 'Element has zero bounding box' };
    const pad = 4;
    annotate({
      x: r.left - pad,
      y: r.top - pad,
      width: r.width + pad * 2,
      height: r.height + pad * 2,
      label,
      color,
      ttlMs,
    });
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  }

  function markAgentInput(x, y) {
    window.__cdpLastAgentPt = { x, y, ts: Date.now() };
  }

  function clear() {
    for (const t of activeTimers) clearTimeout(t);
    activeTimers.clear();
    annotations.textContent = '';
    cursor.style.opacity = '0';
  }

  function destroy() {
    clear();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('mousemove', onMouseMove, true);
    host.remove();
    delete window.__cdpOverlay;
  }

  function getState() {
    return {
      state,
      annotations: annotations.childElementCount,
      preempted: window.__cdpPreempted || null,
      visible: pill.style.display !== 'none',
      text: pillText.textContent,
    };
  }

  window.__cdpOverlay = {
    setStatus,
    showCursor,
    annotate,
    highlightElement,
    markAgentInput,
    clear,
    destroy,
    getState,
    notifyPreempt,
  };
  return true;
})();`;

async function evalOverlay(client, sessionId, expression, timeoutMs = 15000) {
  const res = await client.send(
    'Runtime.evaluate',
    { expression, awaitPromise: false, returnByValue: true },
    sessionId,
    timeoutMs
  );
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Overlay JS error');
  }
  return res.result?.value;
}

export async function ensureOverlay(client, sessionId, { persistOnNav = false, timeoutMs = 15000 } = {}) {
  if (persistOnNav) {
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source: OVERLAY_BOOTSTRAP_SCRIPT }, sessionId, timeoutMs);
  }
  return evalOverlay(client, sessionId, OVERLAY_BOOTSTRAP_SCRIPT, timeoutMs);
}

export async function overlayStatus(client, sessionId, text, state = 'idle', timeoutMs = 15000) {
  await ensureOverlay(client, sessionId, { timeoutMs });
  return evalOverlay(
    client,
    sessionId,
    `window.__cdpOverlay.setStatus(${JSON.stringify(text)}, ${JSON.stringify(state)})`,
    timeoutMs
  );
}

export async function overlayCursor(client, sessionId, x, y, pulse = false, timeoutMs = 15000) {
  return evalOverlay(
    client,
    sessionId,
    `window.__cdpOverlay && window.__cdpOverlay.showCursor(${Number(x)}, ${Number(y)}, ${Boolean(pulse)})`,
    timeoutMs
  );
}

export async function overlayMarkAgentInput(client, sessionId, x, y, timeoutMs = 15000) {
  return evalOverlay(
    client,
    sessionId,
    `window.__cdpLastAgentPt = { x: ${Number(x)}, y: ${Number(y)}, ts: Date.now() }; Boolean(window.__cdpOverlay)`,
    timeoutMs
  );
}

export async function overlayAnnotate(client, sessionId, opts, timeoutMs = 15000) {
  await ensureOverlay(client, sessionId, { timeoutMs });
  return evalOverlay(
    client,
    sessionId,
    `window.__cdpOverlay.annotate(${JSON.stringify(opts)})`,
    timeoutMs
  );
}

export async function overlayHighlight(client, sessionId, targetExpr, opts = {}, timeoutMs = 15000) {
  await ensureOverlay(client, sessionId, { timeoutMs });
  const expr = `(() => {
    const found = ${targetExpr};
    if (found.error) return found;
    return window.__cdpOverlay.highlightElement(
      found.el,
      ${JSON.stringify(opts.label || '')},
      ${JSON.stringify(opts.color || '#38bdf8')},
      ${Number(opts.ttlMs || 0)}
    );
  })()`;
  const val = await evalOverlay(client, sessionId, expr, timeoutMs);
  if (val && val.error) throw new Error(val.error);
  return val;
}

export async function overlayClear(client, sessionId, destroy = false, timeoutMs = 15000) {
  return evalOverlay(
    client,
    sessionId,
    destroy
      ? `window.__cdpOverlay ? (window.__cdpOverlay.destroy(), true) : false`
      : `window.__cdpOverlay ? (window.__cdpOverlay.clear(), true) : false`,
    timeoutMs
  );
}
