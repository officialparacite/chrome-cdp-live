/**
 * chrome-cdp-live-decide: Zero-dependency client for local System-One decision
 * models via Ollama's POST /v1/systemone endpoint (single forward pass, zero
 * prose generation, zero cloud tokens).
 *
 * Designed for RTX 3050 Ti (4 GB VRAM): defaults to pplx-decider-flash:4b.
 */

export const DEFAULT_OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
export const DEFAULT_DECIDE_MODEL = process.env.CHROME_CDP_DECIDE_MODEL || 'pplx-decider-flash:4b';
const MAX_CHOICE_OPTS = 25; // Ollama /v1/systemone allows 2-26 options (leaving 1 slot for 'none')
const MAX_TRIAGE_BATCH = 25;

function normalizeHost(host) {
  let h = String(host || DEFAULT_OLLAMA_HOST).trim();
  if (!/^https?:\/\//i.test(h)) h = `http://${h}`;
  return h.replace(/\/+$/, '');
}

function formatItemSummary(it) {
  const labelPart = it.label ? ` "${it.label}"` : '';
  const attrPart = it.attrs && it.attrs.length ? ` (${it.attrs.join(', ')})` : '';
  const hrefPart = it.href ? ` -> ${it.href}` : '';
  return `<${it.tag}>${labelPart}${attrPart}${hrefPart}`.slice(0, 180);
}

function formatRequestCompact(r) {
  const seq = r.seq !== undefined ? `#${r.seq}` : r.id;
  const st = r.error ? `ERR:${r.error}` : (r.status ?? 'PENDING');
  const tags = [];
  if (r.hasCookie) tags.push('Cookie');
  if (r.hasAuth) tags.push('Auth');
  if (r.hasPostData) tags.push('body');
  if (r.hasSetCookie) tags.push('Set-Cookie');
  const tagStr = tags.length ? ` [${tags.join(',')}]` : '';
  const typeStr = r.resourceType ? ` (${r.resourceType})` : '';
  return `[${seq}] [${st}] ${r.method} ${r.url}${typeStr}${tagStr}`;
}

export async function systemOneQuery({
  host = DEFAULT_OLLAMA_HOST,
  model = DEFAULT_DECIDE_MODEL,
  state,
  questions,
  images,
  timeoutMs = 15000,
}) {
  const baseUrl = normalizeHost(host);
  const url = `${baseUrl}/v1/systemone`;
  const payload = {
    model,
    state: String(state ?? ''),
    questions,
  };
  if (Array.isArray(images) && images.length > 0) {
    payload.images = images;
  }

  const start = Date.now();
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err?.cause?.code || err?.message || String(err);
    throw new Error(
      `Could not reach Ollama System-One endpoint at ${url} (${msg}).\n` +
      `To install and start on Arch/CUDA:\n` +
      `  sudo pacman -S --needed ollama-cuda && sudo systemctl enable --now ollama && ollama pull ${DEFAULT_DECIDE_MODEL}`
    );
  }

  const latencyMs = Date.now() - start;
  const raw = await res.text();
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON from ${url} (HTTP ${res.status}): ${raw.slice(0, 300)}`);
  }

  if (!res.ok) {
    const errMsg = data?.error?.message || data?.error || raw.slice(0, 300);
    const hint = /not found|pull/i.test(String(errMsg)) ? `\nTry: ollama pull ${model}` : '';
    throw new Error(`Ollama /v1/systemone error (HTTP ${res.status}): ${errMsg}${hint}`);
  }

  return {
    answers: data.answers || {},
    usage: data.usage || {},
    model: data.model || model,
    latencyMs,
  };
}

function addUsage(acc, u) {
  acc.input_tokens = (acc.input_tokens || 0) + (u?.input_tokens || 0);
  acc.output_tokens = (acc.output_tokens || 0) + (u?.output_tokens || 0);
}

export async function decideElement({
  snapshot,
  goal,
  host = DEFAULT_OLLAMA_HOST,
  model = DEFAULT_DECIDE_MODEL,
  timeoutMs = 15000,
}) {
  const items = snapshot?.items || [];
  if (items.length === 0) {
    return { ref: 'none', item: null, confidence: 1, latencyMs: 0, passes: 0, model, usage: {} };
  }

  const byRef = new Map(items.map((it) => [it.ref, it]));
  const chunks = [];
  for (let i = 0; i < items.length; i += MAX_CHOICE_OPTS) {
    chunks.push(items.slice(i, i + MAX_CHOICE_OPTS));
  }

  const state = `Page: ${snapshot.title || '(untitled)'} (${snapshot.url || ''})\nGoal: ${goal}`;
  const instructions = "Choose the single element to click to achieve the goal, or 'none' if none fit.";
  let totalLatency = 0;
  let passes = 0;
  const usage = { input_tokens: 0, output_tokens: 0 };
  const winners = [];

  for (const chunk of chunks) {
    const criteria = {};
    for (const it of chunk) {
      criteria[it.ref] = formatItemSummary(it);
    }
    criteria.none = 'None of these elements match the goal';

    const res = await systemOneQuery({
      host,
      model,
      state,
      questions: {
        target: { type: 'choice', instructions, criteria },
      },
      timeoutMs,
    });
    totalLatency += res.latencyMs;
    passes += 1;
    addUsage(usage, res.usage);

    const ans = res.answers.target || {};
    const choice = ans.choice || 'none';
    const conf = typeof ans.confidence === 'number'
      ? ans.confidence
      : (ans.probabilities?.[choice] ?? 0);

    if (choice !== 'none' && byRef.has(choice)) {
      winners.push({ ref: choice, item: byRef.get(choice), confidence: conf, probabilities: ans.probabilities || {} });
    } else if (chunks.length === 1) {
      return {
        ref: 'none',
        item: null,
        confidence: conf,
        probabilities: ans.probabilities || {},
        latencyMs: totalLatency,
        passes,
        model: res.model,
        usage,
      };
    }
  }

  if (winners.length === 0) {
    return { ref: 'none', item: null, confidence: 0, latencyMs: totalLatency, passes, model, usage };
  }
  if (winners.length === 1) {
    return { ...winners[0], latencyMs: totalLatency, passes, model, usage };
  }

  // Final tournament round across chunk winners
  const criteria = {};
  for (const w of winners.slice(0, MAX_CHOICE_OPTS)) {
    criteria[w.ref] = formatItemSummary(w.item);
  }
  criteria.none = 'None of these elements match the goal';

  const finalRes = await systemOneQuery({
    host,
    model,
    state,
    questions: {
      target: { type: 'choice', instructions, criteria },
    },
    timeoutMs,
  });
  totalLatency += finalRes.latencyMs;
  passes += 1;
  addUsage(usage, finalRes.usage);

  const ans = finalRes.answers.target || {};
  const choice = ans.choice || 'none';
  const conf = typeof ans.confidence === 'number'
    ? ans.confidence
    : (ans.probabilities?.[choice] ?? 0);

  return {
    ref: choice !== 'none' && byRef.has(choice) ? choice : 'none',
    item: byRef.get(choice) || null,
    confidence: conf,
    probabilities: ans.probabilities || {},
    latencyMs: totalLatency,
    passes,
    model: finalRes.model,
    usage,
  };
}

export async function triageNetwork({
  requests,
  goal,
  host = DEFAULT_OLLAMA_HOST,
  model = DEFAULT_DECIDE_MODEL,
  threshold = 0.4,
  top = 15,
  timeoutMs = 20000,
}) {
  const list = requests || [];
  if (list.length === 0) {
    return { scored: [], totalEvaluated: 0, latencyMs: 0, passes: 0, model, usage: {} };
  }

  let totalLatency = 0;
  let passes = 0;
  const usage = { input_tokens: 0, output_tokens: 0 };
  const allScored = [];

  for (let i = 0; i < list.length; i += MAX_TRIAGE_BATCH) {
    const batch = list.slice(i, i + MAX_TRIAGE_BATCH);
    const lines = batch.map(formatRequestCompact);
    const state = `Goal: ${goal}\nHTTP Requests:\n${lines.join('\n')}`;
    const questions = {};
    for (const r of batch) {
      const key = `q_${r.seq ?? r.id}`;
      questions[key] = {
        type: 'noul',
        instructions: `Is request #${r.seq ?? r.id} (${r.method} ${r.url}) relevant to the goal: ${goal}?`,
      };
    }

    const res = await systemOneQuery({ host, model, state, questions, timeoutMs });
    totalLatency += res.latencyMs;
    passes += 1;
    addUsage(usage, res.usage);

    for (const r of batch) {
      const key = `q_${r.seq ?? r.id}`;
      const score = Number(res.answers[key]?.noul ?? 0);
      allScored.push({ score, request: r, compact: formatRequestCompact(r) });
    }
  }

  allScored.sort((a, b) => b.score - a.score);
  const above = allScored.filter((s) => s.score >= threshold);
  const picked = (above.length > 0 ? above : allScored.slice(0, 3)).slice(0, top);

  return {
    scored: picked,
    totalEvaluated: list.length,
    latencyMs: totalLatency,
    passes,
    model,
    usage,
  };
}

export async function checkPage({
  title,
  url,
  text,
  question,
  host = DEFAULT_OLLAMA_HOST,
  model = DEFAULT_DECIDE_MODEL,
  timeoutMs = 15000,
}) {
  const state = `Title: ${title || '(untitled)'}\nURL: ${url || ''}\nContent:\n${text || ''}`;
  const res = await systemOneQuery({
    host,
    model,
    state,
    questions: {
      q: { type: 'noul', instructions: String(question) },
    },
    timeoutMs,
  });
  const score = Number(res.answers.q?.noul ?? 0);
  return {
    yes: score >= 0.5,
    score,
    latencyMs: res.latencyMs,
    model: res.model,
    usage: res.usage,
  };
}
