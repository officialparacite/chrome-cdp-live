# chrome-cdp-live

Zero-dependency, **zero-video, zero-audio**, event-driven upgrade to `chrome-cdp`
built for full raw visibility (zero guardrails, no hidden requests/cookies/bodies)
and low-token multi-step automation.

Repository: `git@github.com:officialparacite/chrome-cdp-live.git`

## What's new over baseline `chrome-cdp`

- **Full raw HTTP wire capture (`*ExtraInfo` + redirects)**: merges CDP's
  `Network.requestWillBeSentExtraInfo` (real `Cookie` / `HttpOnly` cookies) and
  `Network.responseReceivedExtraInfo` (real `Set-Cookie` headers), preserves
  redirect hops with distinct `[#seq]` IDs, and keeps full `postData` and
  on-demand response bodies via `chrome-cdp -t <tab> req <seq>` (plus `--curl`).
- **WebSocket frame capture**: buffers raw sent/received WS frames (`events ws`,
  `tail ws`).
- **Per-tab daemon watchers (`watch`, `unwatch`, `watchers`)**: auto-starts
  silently on `snapshot` or `--diff` (no overlay unless you pass `--overlay`).
  All buffering stays in local RAM at **0 token cost**.
- **Instant event reads (`events`) & live streaming (`tail`)**: **nothing is
  hidden by default**; optional `--filter`, `--status`, `--type`, `--full` let
  you slice when you want.
- **Event-driven waits**: `wait --network-idle [ms]`, `wait --response <substr>`,
  `wait --url <substr>`, and `wait --console <substr>`.
- **Snapshot diffs & action receipts (`--diff`)**: `snapshot --diff` and
  `click/type/key/select/nav ... --diff` return only `+ / ~ / -` changed
  elements plus any new console/HTTP errors in one turn (auto falls back to full
  snapshot on URL change or `>50%` DOM churn).
- **Opt-in Shadow-DOM overlay & preemption (`overlay`, `resume`)**: status pill
  with Stop button, click cursor ripple, highlight boxes/annotations, and
  instant preemption on double-`Esc`, Stop click, or physical mouse move during
  `acting`.

## Files

- `scripts/chrome-cdp.mjs` — CLI client
- `scripts/chrome-cdp-daemon.mjs` — persistent Unix-socket multiplexer & raw watcher daemon
- `scripts/chrome-cdp-overlay.mjs` — opt-in Shadow-DOM overlay & preemption detector
- `scripts/chrome-check.sh` — browser reachability check
- `systemd/chrome-cdp-live-daemon.service` — portable user systemd template (not enabled by default)
- `bench/compare.mjs` — local 80-element app, raw `Cookie`/`Set-Cookie`/redirect/`--curl`, wait & overlay benchmark
- `bench/compare-real.mjs` — live GitHub SPA & Wikipedia search comparison
- `SKILL.md` & `references/cdp-reference.md` — agent skill docs

## Run side-by-side benchmarks

```bash
node bench/compare.mjs       # local app + raw Cookie/Set-Cookie/redirect/curl/wait/overlay tests
node bench/compare-real.mjs  # live GitHub SPA & Wikipedia search comparison
```
