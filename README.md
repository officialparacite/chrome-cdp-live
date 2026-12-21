# chrome-cdp-live

Zero-dependency, **zero-video, zero-audio**, event-driven upgrade to `chrome-cdp`.

Built in a separate directory so it can be benchmarked side-by-side against the
existing `~/.agents/skills/chrome-cdp` before replacing anything.

Repository: `git@github.com:officialparacite/chrome-cdp-live.git`

## What's new over baseline `chrome-cdp`

- **Per-tab daemon watchers (`watch`, `unwatch`, `watchers`)**: buffers console
  logs, JS exceptions, network requests/statuses/failures, and navigation events
  in local RAM at **0 token cost**.
- **Instant event reads (`events`) & live streaming (`tail`)**: read buffered
  errors immediately (`0 ms` sleep) instead of running `console --duration 3000`.
- **Event-driven waits**: `wait --network-idle [ms]`, `wait --response <substr>`,
  `wait --url <substr>`, and `wait --console <substr>`.
- **Snapshot diffs & action receipts (`--diff`)**: `snapshot --diff` and
  `click/type/key/select/nav ... --diff` return only `+ / ~ / -` changed
  elements plus any new console/HTTP errors in a single turn (auto-falls back to
  a full snapshot on URL change or `>50%` DOM churn).
- **Local Shadow-DOM overlay & preemption (`overlay`, `resume`)**: status pill
  with Stop button, click cursor ripple, highlight boxes/annotations, and
  instant preemption on double-`Esc`, Stop click, or physical mouse move during
  `acting` state (halts running `batch` calls cleanly).

## Files

- `scripts/chrome-cdp.mjs` — CLI client
- `scripts/chrome-cdp-daemon.mjs` — persistent Unix-socket multiplexer & watcher daemon
- `scripts/chrome-cdp-overlay.mjs` — Shadow-DOM overlay & preemption detector
- `scripts/chrome-check.sh` — browser reachability check
- `systemd/chrome-cdp-live-daemon.service` — portable user systemd template (not enabled by default)
- `bench/compare.mjs` — side-by-side local 80-element app benchmark vs baseline `chrome-cdp`
- `bench/compare-real.mjs` — side-by-side real-website benchmark (GitHub SPA & Wikipedia live search)
- `SKILL.md` & `references/cdp-reference.md` — agent skill docs

## Run side-by-side benchmarks

```bash
node bench/compare.mjs       # local 80-element app + error/wait/overlay tests
node bench/compare-real.mjs  # live GitHub SPA & Wikipedia search comparison
```

Tip: on asset-heavy SPAs (like GitHub), avoid raw `events all` without filters
since page-load scripts/fonts/images fill the 200-entry network buffer. Prefer
`events console`, `events network --status 4`, or `events network --filter /api/`.

Uses a dedicated temporary daemon socket (`/tmp/chrome-cdp-live-bench.sock`), a
local test web app on `127.0.0.1:0`, and disposable Chrome tabs without touching
your existing tabs or installed `chrome-cdp-daemon.service`.
