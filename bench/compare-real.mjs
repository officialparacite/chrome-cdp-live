#!/usr/bin/env node
/**
 * Real-website side-by-side benchmark comparing baseline `chrome-cdp` vs
 * `chrome-cdp-live` on:
 *   A) GitHub SPA (https://github.com/officialparacite/banana-studio)
 *   B) Wikipedia Live Search (https://en.wikipedia.org/wiki/WebSocket)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIVE_ROOT = path.resolve(__dirname, '..');
const LIVE_CLI = path.join(LIVE_ROOT, 'scripts/chrome-cdp.mjs');
const LIVE_DAEMON = path.join(LIVE_ROOT, 'scripts/chrome-cdp-daemon.mjs');
const BASE_CLI = process.env.BASE_CHROME_CDP || '/home/paracite/.local/bin/chrome-cdp';
const BENCH_SOCK = '/tmp/chrome-cdp-live-real-bench.sock';
const BASE_PROMPT_TOKENS = 1500;

const GITHUB_URL = 'https://github.com/officialparacite/banana-studio';
const WIKI_URL = 'https://en.wikipedia.org/wiki/WebSocket';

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

function runCli(bin, args, { env = {}, timeoutMs = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(bin, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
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
  const stepDetails = [];
  let totalMs = 0;
  for (const s of steps) {
    const res = await runCli(bin, s.args, { env });
    if (res.code !== 0) {
      throw new Error(`[${label}] step ${JSON.stringify(s.args)} failed (code=${res.code}): ${res.stderr || res.stdout}`);
    }
    outputs.push(res.stdout);
    stepDetails.push({ args: s.args.slice(2).join(' '), ms: res.ms, chars: res.stdout.length });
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
    stepDetails,
  };
}

function excerpt(str, maxLines = 14) {
  const lines = str.split('\n');
  if (lines.length <= maxLines) return str;
  return `${lines.slice(0, maxLines).join('\n')}\n... (${lines.length - maxLines} more lines)`;
}

function printTable(title, base, live, baseOk, liveOk, extraLines = []) {
  const charPct = Math.round((1 - live.outputChars / Math.max(base.outputChars, 1)) * 100);
  const cumPct = Math.round((1 - live.estCumulativeTokens / Math.max(base.estCumulativeTokens, 1)) * 100);
  const speedPct = Math.round((1 - live.wallMs / Math.max(base.wallMs, 1)) * 100);
  console.log(`\n${title}`);
  console.log(`  Metric                  | Baseline | Live     | Delta`);
  console.log(`  ------------------------+----------+----------+-------`);
  console.log(`  CLI calls (LLM turns)   | ${String(base.calls).padEnd(8)} | ${String(live.calls).padEnd(8)} | ${live.calls - base.calls}`);
  console.log(`  Wall-clock time (ms)    | ${String(base.wallMs).padEnd(8)} | ${String(live.wallMs).padEnd(8)} | ${speedPct >= 0 ? `-${speedPct}%` : `+${-speedPct}%`}`);
  console.log(`  Total output chars      | ${String(base.outputChars).padEnd(8)} | ${String(live.outputChars).padEnd(8)} | ${charPct >= 0 ? `-${charPct}%` : `+${-charPct}%`}`);
  console.log(`  Est. output tokens      | ${String(base.estOutputTokens).padEnd(8)} | ${String(live.estOutputTokens).padEnd(8)} | ${charPct >= 0 ? `-${charPct}%` : `+${-charPct}%`}`);
  console.log(`  Est. cumulative tokens  | ${String(base.estCumulativeTokens).padEnd(8)} | ${String(live.estCumulativeTokens).padEnd(8)} | ${cumPct >= 0 ? `-${cumPct}%` : `+${-cumPct}%`}`);
  console.log(`  Accuracy                | ${baseOk ? 'PASS' : 'FAIL'}     | ${liveOk ? 'PASS' : 'FAIL'}     |`);
  for (const l of extraLines) console.log(`  ${l}`);
}

async function main() {
  try { fs.unlinkSync(BENCH_SOCK); } catch {}
  const daemon = spawn('/usr/bin/node', [LIVE_DAEMON], {
    env: { ...process.env, CHROME_CDP_SOCKET: BENCH_SOCK },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let daemonErr = '';
  daemon.stderr.on('data', (c) => { daemonErr += c; });

  const liveEnv = { CHROME_CDP_SOCKET: BENCH_SOCK };
  const tabsToClose = [];

  const openBaseTab = async (url) => {
    const r = await runCli(BASE_CLI, ['open', '--wait', url]);
    if (r.code !== 0) throw new Error(`Base open ${url} failed: ${r.stderr}`);
    const id = r.stdout.split('\n')[0].trim();
    tabsToClose.push({ bin: BASE_CLI, env: {}, id });
    return id;
  };
  const openLiveTab = async (url) => {
    const r = await runCli(LIVE_CLI, ['open', '--wait', url], { env: liveEnv });
    if (r.code !== 0) throw new Error(`Live open ${url} failed: ${r.stderr}`);
    const id = r.stdout.split('\n')[0].trim();
    tabsToClose.push({ bin: LIVE_CLI, env: liveEnv, id });
    return id;
  };

  try {
    await waitForSocket(BENCH_SOCK, 5000);

    // =========================================================================
    // SITE A — GitHub SPA
    // =========================================================================
    const ghIssuesSel = 'a[href="/officialparacite/banana-studio/issues"]';
    const ghBaseId = await openBaseTab(GITHUB_URL);
    await runCli(BASE_CLI, ['-t', ghBaseId, 'wait', ghIssuesSel]);
    const ghBase = await runSequence('gh-baseline', BASE_CLI, {}, [
      { args: ['-t', ghBaseId, 'snapshot'] },
      { args: ['-t', ghBaseId, 'click', 'button', '--text', 'Code'] },
      { args: ['-t', ghBaseId, 'wait', '300'] },
      { args: ['-t', ghBaseId, 'snapshot'] },
      { args: ['-t', ghBaseId, 'key', 'Escape'] },
      { args: ['-t', ghBaseId, 'click', ghIssuesSel] },
      { args: ['-t', ghBaseId, 'wait', '800'] },
      { args: ['-t', ghBaseId, 'snapshot'] },
      { args: ['-t', ghBaseId, 'console', '--duration', '500'] },
    ]);

    const ghLiveId = await openLiveTab(GITHUB_URL);
    await runCli(LIVE_CLI, ['-t', ghLiveId, 'wait', ghIssuesSel], { env: liveEnv });
    const ghLive = await runSequence('gh-live', LIVE_CLI, liveEnv, [
      { args: ['-t', ghLiveId, 'watch', '--overlay'] },
      { args: ['-t', ghLiveId, 'snapshot'] },
      { args: ['-t', ghLiveId, 'click', 'button', '--text', 'Code', '--diff', '--settle', '250'] },
      { args: ['-t', ghLiveId, 'key', 'Escape', '--diff', '--settle', '200'] },
      { args: ['-t', ghLiveId, 'click', ghIssuesSel, '--diff', '--settle', '900'] },
      { args: ['-t', ghLiveId, 'events', 'all'] },
    ]);

    const dropdownRe = /(HTTPS|SSH|Clone|Download ZIP|GitHub CLI)/i;
    const ghBaseSawDropdown = dropdownRe.test(ghBase.outputs[3]);
    const ghBaseSawIssues = /\/issues/i.test(ghBase.outputs[7]);
    const ghLiveSawDropdown = dropdownRe.test(ghLive.outputs[2]);
    const ghLiveUsedDiff = ghLive.outputs[2].includes('# Diff (');
    const ghLiveSawIssues = /\/issues/i.test(ghLive.outputs[4]);
    const ghLiveUrlFallback = ghLive.outputs[4].includes('[full: url changed]');
    const ghLiveNetEvents = (ghLive.outputs[5].match(/^\[(?:\d{3}|PENDING|ERR:)/gm) || []).length;

    printTable(
      '=== SITE A — GitHub SPA (officialparacite/banana-studio) ===',
      ghBase,
      ghLive,
      ghBaseSawDropdown && ghBaseSawIssues,
      ghLiveSawDropdown && ghLiveSawIssues,
      [
        `GitHub Code dropdown seen:  baseline=${ghBaseSawDropdown}, live=${ghLiveSawDropdown} (usedDiff=${ghLiveUsedDiff})`,
        `GitHub Issues nav verified: baseline=${ghBaseSawIssues}, live=${ghLiveSawIssues} (urlFallback=${ghLiveUrlFallback})`,
        `Live events captured:       ${ghLiveNetEvents} network entries (0ms read)`,
      ]
    );
    console.log('\n--- Live GitHub "click Code --diff" excerpt ---');
    console.log(excerpt(ghLive.outputs[2], 16));
    console.log('\n--- Live GitHub "key Escape --diff" excerpt ---');
    console.log(excerpt(ghLive.outputs[3], 12));

    // =========================================================================
    // SITE B — Wikipedia Live Search
    // =========================================================================
    const wkBaseId = await openBaseTab(WIKI_URL);
    await runCli(BASE_CLI, ['-t', wkBaseId, 'wait', 'input#searchInput']);
    const wkBase = await runSequence('wiki-baseline', BASE_CLI, {}, [
      { args: ['-t', wkBaseId, 'snapshot'] },
      { args: ['-t', wkBaseId, 'type', 'input#searchInput', 'Chrome DevTools'] },
      { args: ['-t', wkBaseId, 'wait', '800'] },
      { args: ['-t', wkBaseId, 'snapshot'] },
    ]);

    const wkLiveId = await openLiveTab(WIKI_URL);
    await runCli(LIVE_CLI, ['-t', wkLiveId, 'wait', 'input#searchInput'], { env: liveEnv });
    const wkLive = await runSequence('wiki-live', LIVE_CLI, liveEnv, [
      { args: ['-t', wkLiveId, 'watch'] },
      { args: ['-t', wkLiveId, 'snapshot'] },
      { args: ['-t', wkLiveId, 'type', 'input#searchInput', 'Chrome DevTools'] },
      { args: ['-t', wkLiveId, 'wait', '--response', 'search/title'] },
      { args: ['-t', wkLiveId, 'snapshot', '--diff'] },
      { args: ['-t', wkLiveId, 'events', 'network', '--filter', 'search'] },
    ]);

    const wikiSuggestRe = /(Chrome DevTools|Search for pages containing|Google Chrome)/i;
    const wkBaseSawSuggest = wikiSuggestRe.test(wkBase.outputs[3]);
    const wkLiveSawSuggest = wikiSuggestRe.test(wkLive.outputs[4]);
    const wkLiveUsedDiff = wkLive.outputs[4].includes('# Diff (');
    const wkLiveCaughtApi = /\[200\].*search/i.test(wkLive.outputs[3]) || /\[200\].*search/i.test(wkLive.outputs[5]);

    printTable(
      '=== SITE B — Wikipedia Live Search (/wiki/WebSocket) ===',
      wkBase,
      wkLive,
      wkBaseSawSuggest,
      wkLiveSawSuggest,
      [
        `Autocomplete suggestions:   baseline=${wkBaseSawSuggest}, live=${wkLiveSawSuggest} (usedDiff=${wkLiveUsedDiff})`,
        `Live search API 200 caught: ${wkLiveCaughtApi} (wait --response=${wkLive.stepDetails[3].ms}ms)`,
      ]
    );
    console.log('\n--- Live Wikipedia "snapshot --diff" excerpt ---');
    console.log(excerpt(wkLive.outputs[4], 16));
    console.log('\n--- Live Wikipedia "events network --filter search" ---');
    console.log(excerpt(wkLive.outputs[5], 8));

    if (daemonErr.trim()) {
      console.log('\nDaemon stderr:\n' + daemonErr.trim());
    }
  } finally {
    for (const t of tabsToClose) {
      await runCli(t.bin, ['close', t.id], { env: t.env }).catch(() => {});
    }
    daemon.kill('SIGTERM');
    await sleep(150);
    try { fs.unlinkSync(BENCH_SOCK); } catch {}
  }
}

main().catch((err) => {
  console.error('Real-site benchmark error:', err);
  process.exit(1);
});
