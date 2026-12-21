#!/usr/bin/env node
/**
 * End-to-end test for chrome-cdp-live's local System-One decision commands
 * (decide, triage-net, check) against a local mock Ollama /v1/systemone server
 * and a live disposable Chrome tab.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_CLI = path.join(__dirname, '../scripts/chrome-cdp-live.mjs');

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(LIVE_CLI, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim(), ms: Date.now() - start });
    });
  });
}

function startMockOllama() {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer((req, res) => {
      if (req.url !== '/v1/systemone' || req.method !== 'POST') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw);
        calls.push(body);
        const answers = {};
        for (const [qKey, qSpec] of Object.entries(body.questions || {})) {
          if (qSpec.type === 'choice') {
            const entries = Object.entries(qSpec.criteria || {});
            let winner = 'none';
            for (const [opt, desc] of entries) {
              if (opt === 'none') continue;
              if (/open settings/i.test(desc)) {
                winner = opt;
                break;
              }
            }
            const probs = {};
            for (const [opt] of entries) probs[opt] = opt === winner ? 0.96 : 0.01;
            answers[qKey] = {
              type: 'choice',
              choice: winner,
              probabilities: probs,
              confidence: winner === 'none' ? 0.8 : 0.96,
            };
          } else if (qSpec.type === 'noul') {
            const instr = String(qSpec.instructions || '');
            let score = 0.08;
            if (/\/api\/auth\/token/i.test(instr)) score = 0.95;
            else if (/\/api\/profile/i.test(instr)) score = 0.42;
            else if (/confirmation banner/i.test(instr)) {
              score = /Settings opened successfully/i.test(body.state || '') ? 0.94 : 0.05;
            }
            answers[qKey] = { type: 'noul', noul: score };
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: body.model,
          answers,
          usage: { input_tokens: Math.ceil((body.state || '').length / 4), output_tokens: 0 },
        }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, calls });
    });
  });
}

function startAppServer() {
  return new Promise((resolve) => {
    const buttons = Array.from({ length: 28 }, (_, i) =>
      `<button type="button">Action ${i + 1}</button>`
    ).join('\n');
    const html = `<!doctype html><html><head><title>Decide Test</title></head><body>
      ${buttons}
      <button type="button" id="settings-btn" onclick="const d=document.createElement('div');d.id='banner';d.textContent='Settings opened successfully';document.body.appendChild(d);const b=document.createElement('button');b.textContent='Save Config';document.body.appendChild(b);">Open Settings</button>
      <script>
        async function fireRequests() {
          await fetch('/assets/app.css');
          await fetch('/assets/icon.png');
          await fetch('/api/profile');
          await fetch('/api/auth/token', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer demo' }, body: '{}' });
        }
      </script>
    </body></html>`;

    const server = http.createServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } else if (req.url === '/api/auth/token') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'tok=abc; HttpOnly' });
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function main() {
  const mock = await startMockOllama();
  const app = await startAppServer();
  const env = { OLLAMA_HOST: mock.url };
  let tabId = null;

  try {
    const open = await runCli(['open', app.url], env);
    if (open.code !== 0) throw new Error(`open failed: ${open.stderr}`);
    tabId = open.stdout.split('\n')[0].trim();
    await runCli(['-t', tabId, 'wait', '#settings-btn'], env);
    await runCli(['-t', tabId, 'watch'], env);

    // 1. decide with 29 elements (>25 -> tests multi-chunk tournament!) + --act + --diff
    const dec = await runCli(['-t', tabId, 'decide', '--goal', 'open settings', '--act', '--diff'], env);
    if (dec.code !== 0) throw new Error(`decide failed: ${dec.stderr}`);
    const decideOk = dec.stdout.includes('Decision: @29')
      && dec.stdout.includes('2 passes')
      && dec.stdout.includes('Clicked <button> "Open Settings"')
      && dec.stdout.includes('Save Config');

    // 2. check yes/no on updated page
    const chk = await runCli(['-t', tabId, 'check', 'Is the confirmation banner visible?'], env);
    if (chk.code !== 0) throw new Error(`check failed: ${chk.stderr}`);
    const checkOk = chk.stdout.startsWith('YES (0.94');

    // 3. triage-net on buffered raw requests
    await runCli(['-t', tabId, 'eval', 'fireRequests()'], env);
    const tri = await runCli(['-t', tabId, 'triage-net', '--goal', 'find auth token API', '--top', '3'], env);
    if (tri.code !== 0) throw new Error(`triage-net failed: ${tri.stderr}`);
    const triLines = tri.stdout.split('\n');
    const triageOk = triLines[0].includes('[0.95]') && triLines[0].includes('/api/auth/token')
      && triLines[0].includes('Auth,body') && triLines[0].includes('res:Set-Cookie');

    console.log('=== LOCAL DECISION MODEL TESTS ===');
    console.log(`decide (--act --diff, 2-pass tournament): ${decideOk ? 'PASS' : 'FAIL'}`);
    console.log(`  ${dec.stdout.split('\n').join('\n  ')}`);
    console.log(`check (noul yes/no):                      ${checkOk ? 'PASS' : 'FAIL'} -> ${chk.stdout}`);
    console.log(`triage-net (parallel noul API ranking):   ${triageOk ? 'PASS' : 'FAIL'}`);
    console.log(`  ${tri.stdout.split('\n').join('\n  ')}`);

    if (!decideOk || !checkOk || !triageOk) {
      process.exit(1);
    }
  } finally {
    if (tabId) await runCli(['close', tabId], env).catch(() => {});
    mock.server.close();
    app.server.close();
  }
}

main().catch((err) => {
  console.error('test-decide error:', err);
  process.exit(1);
});
