# chrome-cdp-live

Zero-dependency, **zero-video, zero-audio**, event-driven Chrome DevTools
Protocol CLI, persistent WebSocket multiplexer/watcher daemon, and Agent Skill
built for full raw visibility (no hidden requests/cookies/bodies) and low-token
multi-step automation.

Repository: `git@github.com:officialparacite/chrome-cdp-live.git`

## Quick install

1. Clone to `~/Projects/chrome-cdp-live`:
   ```bash
   git clone git@github.com:officialparacite/chrome-cdp-live.git ~/Projects/chrome-cdp-live
   ```
2. Symlink the CLI onto your `PATH`:
   ```bash
   mkdir -p ~/.local/bin
   ln -sfn ~/Projects/chrome-cdp-live/scripts/chrome-cdp-live.mjs ~/.local/bin/chrome-cdp-live
   ```
3. Symlink the skill into your agents' skills folders:
   ```bash
   ln -sfn ~/Projects/chrome-cdp-live ~/.agents/skills/chrome-cdp-live
   ln -sfn ~/Projects/chrome-cdp-live ~/.gemini/config/skills/chrome-cdp-live
   ln -sfn ~/Projects/chrome-cdp-live ~/.claude/skills/chrome-cdp-live
   ln -sfn ~/Projects/chrome-cdp-live ~/.config/opencode/skills/chrome-cdp-live
   ```
4. Install and start the persistent daemon:
   ```bash
   mkdir -p ~/.config/systemd/user
   cp ~/Projects/chrome-cdp-live/systemd/chrome-cdp-live-daemon.service ~/.config/systemd/user/
   systemctl --user daemon-reload
   systemctl --user enable --now chrome-cdp-live-daemon.service
   ```
5. Enable remote debugging in Chrome at `chrome://inspect/#remote-debugging` (tick **Allow remote debugging for this browser instance**).

Check state anytime with `chrome-cdp-live daemon status`.

## What's included

- `scripts/chrome-cdp-live.mjs` — CLI client (`chrome-cdp-live`)
- `scripts/chrome-cdp-live-daemon.mjs` — persistent Unix-socket multiplexer & raw HTTP/WS watcher daemon (`~/.local/state/chrome-cdp-live/daemon.sock`)
- `scripts/chrome-cdp-live-overlay.mjs` — opt-in Shadow-DOM visual cursor/highlight overlay & preemption detector (`Stop` button + double-`Esc`)
- `scripts/chrome-cdp-live-decide.mjs` — local System-One decision-model client (Ollama `/v1/systemone`, default `pplx-decider-flash:4b`)
- `scripts/chrome-check.sh` — browser reachability check
- `systemd/chrome-cdp-live-daemon.service` — portable user systemd unit template
- `bench/compare.mjs` — local 80-element app, raw `Cookie`/`Set-Cookie`/redirect/`--curl`, wait & overlay benchmark
- `bench/compare-real.mjs` — live GitHub SPA & Wikipedia search comparison
- `SKILL.md` & `references/cdp-reference.md` — agent skill docs

## Key features

- **Full raw HTTP wire capture (`*ExtraInfo` + redirects)**: merges CDP's
  `Network.requestWillBeSentExtraInfo` (real `Cookie` / `HttpOnly` cookies) and
  `Network.responseReceivedExtraInfo` (real `Set-Cookie` headers), preserves
  redirect hops with distinct `[#seq]` IDs, and keeps full `postData` and
  on-demand response bodies via `chrome-cdp-live -t <tab> req <seq>` (plus `--curl`).
- **WebSocket frame capture**: buffers raw sent/received WS frames (`events ws`, `tail ws`).
- **Auto-watch & diffs**: `snapshot` and `--diff` auto-watch silently (no overlay).
  Append `--diff` to `click`, `type`, `key`, `select`, or `nav` for compact
  `+ / ~ / -` diffs plus new console/HTTP errors in one call.
- **Event-driven waits**: `wait --network-idle [ms]`, `wait --response <substr>`,
  `wait --url <substr>`, and `wait --console <substr>`.
- **Opt-in visual cursor overlay**: `watch --overlay` enables the virtual cursor
  ripple, status pill, and `Stop` / double-`Esc` preemption (physical mouse
  movement never pauses).
- **Local decision model (`decide`, `triage-net`, `check`)**: optional
  single-forward-pass routing, API traffic ranking, and yes/no checks via
  Ollama's `/v1/systemone` endpoint (`pplx-decider-flash:4b` default, 0 cloud tokens).

## Run side-by-side benchmarks

```bash
node bench/compare.mjs       # local app + raw Cookie/Set-Cookie/redirect/curl/wait/overlay tests
node bench/compare-real.mjs  # live GitHub SPA & Wikipedia search comparison
```
