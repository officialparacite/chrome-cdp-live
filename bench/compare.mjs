#!/usr/bin/env node
/**
 * Side-by-side benchmark comparing baseline `chrome-cdp` vs `chrome-cdp-live`
 * against a local 80-element interactive web app in real Chrome.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_ROOT = path.resolve(__dirname, '..');
const LIVE_CLI = path.join(LIVE_ROOT, 'scripts/chrome-cdp-live.mjs');
const LIVE_DAEMON = path.join(LIVE_ROOT, 'scripts/chrome-cdp-live-daemon.mjs');
const BASE_CLI = process.env.BASE_CHROME_CDP || '/home/paracite/Projects/chrome-cdp/scripts/chrome-cdp.mjs';
const BENCH_SOCK = '/tmp/chrome-cdp-live-bench.sock';
const BASE_PROMPT_TOKENS = 1500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function estTokens(chars) {
  return Math.ceil(chars / 4);
}

function cumulativeTokens(turnOutputs) {
  let ctx = BASE_PROMPT_TOKENS;
  let total = 0;
  for (const out of turnOutputs) {
    total += ctx;
    ctx += estTokens(out.length);
  }
  return total;
}

function dashboardHtml() {
  const navLinks = Array.from({ length: 6 }, (_, i) =>
    `<a href="#nav-${i + 1}" class="nav-link">Section ${i + 1}</a>`
  ).join('\n');

  const rows = Array.from({ length: 70 }, (_, i) =>
    `<tr><td>Item ${i + 1}</td><td><button class="row-btn" onclick="console.log('row ${i + 1}')">Open Row ${i + 1}</button></td></tr>`
  ).join('\n');

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Bench Dashboard</title></head>
<body>
  <header>
    <h1>Dashboard</h1>
    <nav>${navLinks}</nav>
    <a id="settings-link" href="/settings">Go to Settings</a>
  </header>
  <main>
    <button id="menu-btn" onclick="openMenu()">Open Quick Menu</button>
    <button id="add-btn" onclick="addItem()">Add Item</button>
    <button id="broken-btn" onclick="saveBroken()">Save Broken</button>
    <button id="slow-btn" onclick="fetchSlow()">Fetch Slow</button>
    <div id="menu-slot"></div>
    <div id="status"></div>
    <table id="items"><tbody>${rows}</tbody></table>
  </main>
  <script>
    function openMenu() {
      const slot = document.getElementById('menu-slot');
      if (slot.childElementCount) return;
      ['Export CSV', 'Duplicate', 'Archive', 'Pin View'].forEach((label, i) => {
        const b = document.createElement('button');
        b.id = 'quick-' + (i + 1);
        b.textContent = label;
        slot.appendChild(b);
      });
    }
    async function addItem() {
      const res = await fetch('/api/items', { method: 'POST' });
      const data = await res.json();
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>Item ' + data.id + '</td><td><button class="row-btn">Open Row ' + data.id + '</button></td>';
      document.querySelector('#items tbody').prepend(tr);
      document.getElementById('status').textContent = 'Added item ' + data.id;
      console.log('Item created');
    }
    async function saveBroken() {
      await fetch('/api/broken', { method: 'POST' });
      setTimeout(() => { throw new Error('Validation crash'); }, 10);
    }
    async function fetchSlow() {
      await fetch('/api/slow');
      console.log('slow-done');
    }
  </script>
</body>
</html>`;
}

function settingsHtml() {
  const controls = Array.from({ length: 15 }, (_, i) =>
    `<div><label>Setting ${i + 1} <input name="setting_${i + 1}" placeholder="Value ${i + 1}"></label></div>`
  ).join('\n');
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Bench Settings</title></head>
<body>
  <h1>Settings</h1>
  <form>${controls}<button type="button" id="save-settings">Save Settings</button></form>
  <a href="/dashboard">Back to Dashboard</a>
</body>
</html>`;
}

function startTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/dashboard' || req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(dashboardHtml());
      } else if (req.url === '/settings') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(settingsHtml());
      } else if (req.url === '/api/items' && req.method === 'POST') {
        setTimeout(() => {
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, id: 81 }));
        }, 250);
      } else if (req.url === '/api/broken' && req.method === 'POST') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Server exploded' }));
      } else if (req.url === '/api/slow') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }, 200);
      } else if (req.url === '/api/login-redirect' && req.method === 'GET') {
        res.writeHead(302, {
          Location: '/api/session',
          'Set-Cookie': [
            'sid=secret_httponly_val; HttpOnly; Path=/',
            'hop=redirect_cookie; Path=/',
          ],
        });
        res.end();
      } else if (req.url === '/api/session' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ authenticated: true, cookieHeader: req.headers.cookie || '' }));
      } else if (req.url === '/api/secret' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': 'refreshed=yes; HttpOnly; Path=/',
          });
          res.end(JSON.stringify({
            ok: true,
            echoedCookie: req.headers.cookie || '',
            echoedAuth: req.headers.authorization || '',
            echoedBody: body,
          }));
        });
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function runCli(bin, args, { env = {}, stdin = null } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(bin, args, {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    if (stdin !== null) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        ms: Date.now() - start,
      });
    });
  });
}

async function waitForSocket(sockPath, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sockPath)) return true;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for daemon socket: ${sockPath}`);
}

async function runSequence(label, bin, env, steps) {
  const outputs = [];
  let totalMs = 0;
  for (const s of steps) {
    const res = await runCli(bin, s.args, { env, stdin: s.stdin ?? null });
    if (res.code !== 0) {
      throw new Error(`[${label}] step ${JSON.stringify(s.args)} failed (code=${res.code}): ${res.stderr || res.stdout}`);
    }
    outputs.push(res.stdout);
    totalMs += res.ms;
  }
  const outputChars = outputs.reduce((acc, o) => acc + o.length, 0);
  return {
    label,
    calls: steps.length,
    wallMs: totalMs,
    outputChars,
    estOutputTokens: estTokens(outputChars),
    estCumulativeTokens: cumulativeTokens(outputs),
    outputs,
  };
}

async function main() {
  const { server, baseUrl } = await startTestServer();
  try { fs.unlinkSync(BENCH_SOCK); } catch {}

  const daemon = spawn('/usr/bin/node', [LIVE_DAEMON], {
    env: { ...process.env, CHROME_CDP_SOCKET: BENCH_SOCK },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemon.stderr.on('data', (c) => { daemonErr += c; });

  const liveEnv = { CHROME_CDP_SOCKET: BENCH_SOCK };
  let baseTabId = null;
  let liveTabId = null;
  const results = {};

  try {
    await waitForSocket(BENCH_SOCK, 5000);

    // Open disposable tabs for baseline and live
    const openBase = await runCli(BASE_CLI, ['open', '--wait', `${baseUrl}/dashboard`]);
    if (openBase.code !== 0) throw new Error(`Base open failed: ${openBase.stderr}`);
    baseTabId = openBase.stdout.split('\n')[0].trim();

    const openLive = await runCli(LIVE_CLI, ['open', '--wait', `${baseUrl}/dashboard`], { env: liveEnv });
    if (openLive.code !== 0) throw new Error(`Live open failed: ${openLive.stderr}`);
    liveTabId = openLive.stdout.split('\n')[0].trim();

    // --- TEST 1: Noisy 80-element dashboard multi-step flow ---
    const baseT1 = await runSequence('baseline', BASE_CLI, {}, [
      { args: ['-t', baseTabId, 'snapshot'] },
      { args: ['-t', baseTabId, 'click', '#menu-btn'] },
      { args: ['-t', baseTabId, 'snapshot'] },
      { args: ['-t', baseTabId, 'click', '#add-btn'] },
      { args: ['-t', baseTabId, 'wait', '400'] },
      { args: ['-t', baseTabId, 'snapshot'] },
      { args: ['-t', baseTabId, 'console', '--duration', '500'] },
    ]);
    const liveT1 = await runSequence('live', LIVE_CLI, liveEnv, [
      { args: ['-t', liveTabId, 'watch'] },
      { args: ['-t', liveTabId, 'snapshot'] },
      { args: ['-t', liveTabId, 'click', '#menu-btn', '--diff'] },
      { args: ['-t', liveTabId, 'click', '#add-btn', '--diff', '--settle', '350'] },
      { args: ['-t', liveTabId, 'events', 'console'] },
    ]);
    const baseT1Ok = baseT1.outputs[2].includes('Export CSV') && baseT1.outputs[5].includes('Open Row 81');
    const liveT1Ok = liveT1.outputs[2].includes('+ ') && liveT1.outputs[2].includes('Export CSV')
      && liveT1.outputs[3].includes('Open Row 81')
      && liveT1.outputs[4].includes('Item created');
    results.test1 = { base: baseT1, live: liveT1, baseT1Ok, liveT1Ok };

    // --- TEST 2: Silent Error Detection (HTTP 500 + uncaught JS exception) ---
    const baseT2Click = await runCli(BASE_CLI, ['-t', baseTabId, 'click', '#broken-btn']);
    const baseT2Console = await runCli(BASE_CLI, ['-t', baseTabId, 'console', '--duration', '500']);
    const liveT2 = await runCli(LIVE_CLI, ['-t', liveTabId, 'click', '#broken-btn', '--diff', '--settle', '250'], { env: liveEnv });
    const baseCaught500 = baseT2Click.stdout.includes('500') || baseT2Console.stdout.includes('500');
    const baseCaughtExc = baseT2Click.stdout.includes('Validation crash') || baseT2Console.stdout.includes('Validation crash');
    const liveCaught500 = liveT2.stdout.includes('500') && liveT2.stdout.includes('/api/broken');
    const liveCaughtExc = liveT2.stdout.includes('Validation crash');
    results.test2 = {
      baseMs: baseT2Click.ms + baseT2Console.ms,
      liveMs: liveT2.ms,
      baseCaught500,
      baseCaughtExc,
      liveCaught500,
      liveCaughtExc,
      liveSample: liveT2.stdout,
    };

    // --- TEST 3: Navigation Fallback Safety (/dashboard -> /settings) ---
    const liveT3 = await runCli(LIVE_CLI, ['-t', liveTabId, 'click', '#settings-link', '--diff', '--settle', '300'], { env: liveEnv });
    const liveT3Ok = liveT3.code === 0
      && liveT3.stdout.includes('[full: url changed]')
      && liveT3.stdout.includes('Save Settings');
    results.test3 = { ok: liveT3Ok, ms: liveT3.ms, chars: liveT3.stdout.length };

    // Navigate back to dashboard for Tests 4 & 5
    await runCli(LIVE_CLI, ['-t', liveTabId, 'nav', `${baseUrl}/dashboard`], { env: liveEnv });
    await runCli(LIVE_CLI, ['-t', liveTabId, 'events', 'all', '--clear'], { env: liveEnv });

    // --- TEST 4: Event-Driven Wait vs Fixed Sleep ---
    const t4Click = await runCli(LIVE_CLI, ['-t', liveTabId, 'click', '#slow-btn'], { env: liveEnv });
    const t4Resp = await runCli(LIVE_CLI, ['-t', liveTabId, 'wait', '--response', '/api/slow'], { env: liveEnv });
    const t4Idle = await runCli(LIVE_CLI, ['-t', liveTabId, 'wait', '--network-idle', '150'], { env: liveEnv });
    const t4Console = await runCli(LIVE_CLI, ['-t', liveTabId, 'wait', '--console', 'slow-done'], { env: liveEnv });
    const liveT4Ok = t4Click.code === 0
      && t4Resp.code === 0 && t4Resp.stdout.includes('200')
      && t4Idle.code === 0 && t4Idle.stdout.includes('Network idle')
      && t4Console.code === 0 && t4Console.stdout.includes('slow-done');
    results.test4 = {
      ok: liveT4Ok,
      responseMs: t4Resp.ms,
      idleMs: t4Idle.ms,
      consoleMs: t4Console.ms,
      responseText: t4Resp.stdout,
      consoleText: t4Console.stdout,
    };

    // --- TEST 5: Overlay & Batch Preemption ---
    const ovWatch = await runCli(LIVE_CLI, ['-t', liveTabId, 'watch', '--overlay'], { env: liveEnv });
    const ovHigh = await runCli(LIVE_CLI, ['-t', liveTabId, 'overlay', 'highlight', '#menu-btn', '--label', 'Menu'], { env: liveEnv });
    const ovAnn = await runCli(LIVE_CLI, ['-t', liveTabId, 'overlay', 'annotate', '--xy', '120,80', '--label', 'Here'], { env: liveEnv });
    const ovCheck = await runCli(LIVE_CLI, ['-t', liveTabId, 'eval', 'window.__cdpOverlay.getState()'], { env: liveEnv });
    const ovClear = await runCli(LIVE_CLI, ['-t', liveTabId, 'overlay', 'clear'], { env: liveEnv });
    // Trigger simulated preemption via __cdpNotify (Stop button / double-Esc)
    await runCli(LIVE_CLI, ['-t', liveTabId, 'eval', "window.__cdpOverlay.notifyPreempt('stop_button')"], { env: liveEnv });
    const batchHalted = await runCli(LIVE_CLI, ['-t', liveTabId, 'batch'], {
      env: liveEnv,
      stdin: JSON.stringify([
        { cmd: 'eval', args: ['1+1'] },
        { cmd: 'eval', args: ['2+2'] },
        { cmd: 'eval', args: ['3+3'] },
      ]),
    });
    const batchHaltedObj = JSON.parse(batchHalted.stdout);
    const resumeRes = await runCli(LIVE_CLI, ['-t', liveTabId, 'resume'], { env: liveEnv });
    const batchAfter = await runCli(LIVE_CLI, ['-t', liveTabId, 'batch'], {
      env: liveEnv,
      stdin: JSON.stringify([{ cmd: 'eval', args: ['6*7'] }]),
    });
    const batchAfterObj = JSON.parse(batchAfter.stdout);
    const ovState = JSON.parse(ovCheck.stdout);
    const liveT5Ok = ovWatch.code === 0
      && ovHigh.code === 0
      && ovAnn.code === 0
      && ovState.annotations >= 4 // box + label + circle + label
      && ovClear.code === 0
      && batchHaltedObj.stopped === true && batchHaltedObj.reason === 'stop_button'
      && resumeRes.code === 0
      && Array.isArray(batchAfterObj) && batchAfterObj[0].result === '42';
    results.test5 = {
      ok: liveT5Ok,
      annotationsCount: ovState.annotations,
      stoppedReason: batchHaltedObj.reason,
      afterResumeResult: Array.isArray(batchAfterObj) ? batchAfterObj[0].result : null,
    };

    // --- TEST 6: Raw API Reverse-Engineering (HttpOnly Cookie, Set-Cookie, redirect hop, postData, body, --curl) ---
    await runCli(LIVE_CLI, ['-t', liveTabId, 'events', 'all', '--clear'], { env: liveEnv });
    const t6Trigger = await runCli(LIVE_CLI, [
      '-t', liveTabId, 'eval',
      `(async () => {
        await fetch('/api/login-redirect', { credentials: 'include' });
        const r = await fetch('/api/secret', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer tok_999' },
          body: JSON.stringify({ action: 'reveal', id: 7 })
        });
        return await r.json();
      })()`,
    ], { env: liveEnv });
    await sleep(150);
    const t6List = await runCli(LIVE_CLI, ['-t', liveTabId, 'events', 'network'], { env: liveEnv });
    const redirMatch = t6List.stdout.match(/\[#(\d+)\]\s+\[302\]\s+GET\s+[^\n]*\/api\/login-redirect/);
    const sessMatch = t6List.stdout.match(/\[#(\d+)\]\s+\[200\]\s+GET\s+[^\n]*\/api\/session/);
    const secretMatch = t6List.stdout.match(/\[#(\d+)\]\s+\[200\]\s+POST\s+[^\n]*\/api\/secret[^\n]*/);
    const redirectSeq = redirMatch ? redirMatch[1] : null;
    const secretSeq = secretMatch ? secretMatch[1] : null;
    const secretLineHasTags = Boolean(secretMatch && secretMatch[0].includes('req:Cookie,Auth,body') && secretMatch[0].includes('res:Set-Cookie'));

    const t6RedirDetail = redirectSeq ? await runCli(LIVE_CLI, ['-t', liveTabId, 'req', redirectSeq], { env: liveEnv }) : { stdout: '' };
    const t6SecretDetail = secretSeq ? await runCli(LIVE_CLI, ['-t', liveTabId, 'req', secretSeq], { env: liveEnv }) : { stdout: '' };
    const t6SecretCurl = secretSeq ? await runCli(LIVE_CLI, ['-t', liveTabId, 'req', secretSeq, '--curl'], { env: liveEnv }) : { stdout: '' };

    const redirHasHopCookie = t6RedirDetail.stdout.includes('hop=redirect_cookie') && t6RedirDetail.stdout.includes('sid=secret_httponly_val');
    const secretHasCookie = t6SecretDetail.stdout.includes('sid=secret_httponly_val');
    const secretHasAuth = t6SecretDetail.stdout.includes('Bearer tok_999');
    const secretHasPostData = t6SecretDetail.stdout.includes('{"action":"reveal","id":7}');
    const secretHasSetCookie = t6SecretDetail.stdout.includes('refreshed=yes');
    const secretHasBody = t6SecretDetail.stdout.includes('echoedCookie') && t6SecretDetail.stdout.includes('sid=secret_httponly_val');
    const curlOk = t6SecretCurl.stdout.includes('curl -X') && t6SecretCurl.stdout.includes("'POST'")
      && t6SecretCurl.stdout.includes('sid=secret_httponly_val')
      && t6SecretCurl.stdout.includes('Bearer tok_999')
      && t6SecretCurl.stdout.includes('--data-raw');

    const liveT6Ok = t6Trigger.code === 0
      && Boolean(redirectSeq) && Boolean(sessMatch) && Boolean(secretSeq)
      && secretLineHasTags && redirHasHopCookie && secretHasCookie
      && secretHasAuth && secretHasPostData && secretHasSetCookie
      && secretHasBody && curlOk;

    results.test6 = {
      ok: liveT6Ok,
      redirectSeq,
      sessSeq: sessMatch ? sessMatch[1] : null,
      secretSeq,
      secretLineHasTags,
      redirHasHopCookie,
      secretHasCookie,
      secretHasAuth,
      secretHasPostData,
      secretHasSetCookie,
      secretHasBody,
      curlOk,
      secretLine: secretMatch ? secretMatch[0] : '(missing)',
    };

    await runCli(LIVE_CLI, ['-t', liveTabId, 'unwatch'], { env: liveEnv });
  } finally {
    if (baseTabId) await runCli(BASE_CLI, ['close', baseTabId]).catch(() => {});
    if (liveTabId) await runCli(LIVE_CLI, ['close', liveTabId], { env: liveEnv }).catch(() => {});
    daemon.kill('SIGTERM');
    await sleep(150);
    try { fs.unlinkSync(BENCH_SOCK); } catch {}
    server.close();
  }

  // Print concise comparison report
  const t1 = results.test1;
  const charPct = Math.round((1 - t1.live.outputChars / t1.base.outputChars) * 100);
  const cumPct = Math.round((1 - t1.live.estCumulativeTokens / t1.base.estCumulativeTokens) * 100);
  const speedPct = Math.round((1 - t1.live.wallMs / t1.base.wallMs) * 100);

  console.log('\n=== SIDE-BY-SIDE COMPARISON REPORT ===\n');
  console.log('Test 1 — 80-element dashboard multi-step flow:');
  console.log(`  Metric                  | Baseline | Live     | Delta`);
  console.log(`  ------------------------+----------+----------+-------`);
  console.log(`  CLI calls (LLM turns)   | ${String(t1.base.calls).padEnd(8)} | ${String(t1.live.calls).padEnd(8)} | ${t1.live.calls - t1.base.calls}`);
  console.log(`  Wall-clock time (ms)    | ${String(t1.base.wallMs).padEnd(8)} | ${String(t1.live.wallMs).padEnd(8)} | ${speedPct >= 0 ? `-${speedPct}%` : `+${-speedPct}%`}`);
  console.log(`  Total output chars      | ${String(t1.base.outputChars).padEnd(8)} | ${String(t1.live.outputChars).padEnd(8)} | ${charPct >= 0 ? `-${charPct}%` : `+${-charPct}%`}`);
  console.log(`  Est. output tokens      | ${String(t1.base.estOutputTokens).padEnd(8)} | ${String(t1.live.estOutputTokens).padEnd(8)} | ${charPct >= 0 ? `-${charPct}%` : `+${-charPct}%`}`);
  console.log(`  Est. cumulative tokens  | ${String(t1.base.estCumulativeTokens).padEnd(8)} | ${String(t1.live.estCumulativeTokens).padEnd(8)} | ${cumPct >= 0 ? `-${cumPct}%` : `+${-cumPct}%`}`);
  console.log(`  Accuracy (items found)  | ${t1.baseT1Ok ? 'PASS' : 'FAIL'}     | ${t1.liveT1Ok ? 'PASS' : 'FAIL'}     |`);

  console.log('\nTest 2 — Silent error detection (HTTP 500 + uncaught JS error):');
  console.log(`  Baseline: caught500=${results.test2.baseCaught500}, caughtExc=${results.test2.baseCaughtExc} (${results.test2.baseMs}ms, 2 calls)`);
  console.log(`  Live:     caught500=${results.test2.liveCaught500}, caughtExc=${results.test2.liveCaughtExc} (${results.test2.liveMs}ms, 1 call)`);

  console.log('\nTest 3 — Navigation fallback safety (/dashboard -> /settings):');
  console.log(`  Live: ${results.test3.ok ? 'PASS' : 'FAIL'} (${results.test3.ms}ms, ${results.test3.chars} chars)`);

  console.log('\nTest 4 — Event-driven wait:');
  console.log(`  Live: ${results.test4.ok ? 'PASS' : 'FAIL'} (response=${results.test4.responseMs}ms, idle=${results.test4.idleMs}ms, console=${results.test4.consoleMs}ms)`);

  console.log('\nTest 5 — Overlay & batch preemption:');
  console.log(`  Live: ${results.test5.ok ? 'PASS' : 'FAIL'} (annotations=${results.test5.annotationsCount}, stoppedReason=${results.test5.stoppedReason}, afterResume=${results.test5.afterResumeResult})`);

  console.log('\nTest 6 — Raw API capture (HttpOnly Cookie, Set-Cookie, redirect hop, postData, body, --curl):');
  console.log(`  Live: ${results.test6.ok ? 'PASS' : 'FAIL'} (hops=#${results.test6.redirectSeq}->#${results.test6.sessSeq}, post=#${results.test6.secretSeq})`);
  console.log(`    tags=${results.test6.secretLineHasTags} redirSetCookie=${results.test6.redirHasHopCookie} reqCookie=${results.test6.secretHasCookie} reqAuth=${results.test6.secretHasAuth} postData=${results.test6.secretHasPostData} resSetCookie=${results.test6.secretHasSetCookie} body=${results.test6.secretHasBody} curl=${results.test6.curlOk}`);
  console.log(`    line: ${results.test6.secretLine}`);

  if (daemonErr.trim()) {
    console.log('\nDaemon stderr:\n' + daemonErr.trim());
  }

  const allPass = t1.baseT1Ok && t1.liveT1Ok
    && results.test2.liveCaught500 && results.test2.liveCaughtExc
    && results.test3.ok && results.test4.ok && results.test5.ok && results.test6.ok;
  console.log(`\nOverall live verification: ${allPass ? 'ALL PASSED' : 'SOME FAILED'}`);
  if (!allPass) process.exit(1);
}

main().catch((err) => {
  console.error('Benchmark error:', err);
  process.exit(1);
});
