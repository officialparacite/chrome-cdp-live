# chrome-cdp-live

Zero-dependency, **zero-video, zero-audio**, event-driven Chrome DevTools
Protocol CLI, persistent WebSocket multiplexer/watcher daemon, and Agent Skill
built for **full raw API reverse engineering** (no hidden requests, cookies,
headers, or bodies) and low-token multi-step automation.

Repository: `git@github.com:officialparacite/chrome-cdp-live.git`

## Requirements

- **Node.js >= 22** (uses built-in `WebSocket` and `fetch`; zero npm dependencies)
- **Google Chrome** (or Chromium / Chrome Beta / Brave) with remote debugging enabled
- **Optional:** `systemd --user` (Linux) for running the persistent daemon automatically on login
- **Optional:** **Ollama** with `tev1:0.8b` for local GPU decision commands (`decide`, `triage-net`, `check`)

## Setup on a New PC

### Option A: One-command install (recommended)

```bash
git clone git@github.com:officialparacite/chrome-cdp-live.git ~/Projects/chrome-cdp-live
cd ~/Projects/chrome-cdp-live
./install.sh --dry-run   # preview actions first
./install.sh             # install CLI, skill symlinks, and user systemd daemon
```

What `install.sh` does:
- Verifies Node.js >= 22 and sets executable bits on `scripts/*.mjs` and `scripts/chrome-check.sh`
- Symlinks `~/.local/bin/chrome-cdp-live` → `<repo>/scripts/chrome-cdp-live.mjs` (and warns if `~/.local/bin` is not on `PATH`)
- Symlinks the skill directory into:
  - `~/.agents/skills/chrome-cdp-live`
  - `~/.gemini/config/skills/chrome-cdp-live`
  - `~/.claude/skills/chrome-cdp-live`
  - `~/.codex/skills/chrome-cdp-live`
  - `~/.config/opencode/skills/chrome-cdp-live`
- Generates `~/.config/systemd/user/chrome-cdp-live-daemon.service` using your detected `node` path and repo location, then runs `systemctl --user enable --now chrome-cdp-live-daemon.service` (pass `--no-systemd` to skip)

### Option B: Manual install

1. Clone the repo (any path works; `~/Projects/chrome-cdp-live` is conventional):
   ```bash
   git clone git@github.com:officialparacite/chrome-cdp-live.git ~/Projects/chrome-cdp-live
   ```
2. Symlink the CLI onto your `PATH`:
   ```bash
   mkdir -p ~/.local/bin
   ln -sfn ~/Projects/chrome-cdp-live/scripts/chrome-cdp-live.mjs ~/.local/bin/chrome-cdp-live
   ```
   Make sure `~/.local/bin` is on your `PATH` (e.g. `export PATH="$HOME/.local/bin:$PATH"` in `~/.bashrc` or `~/.zshrc`).
3. Symlink the skill into your agents' skills directories:
   ```bash
   for d in ~/.agents/skills ~/.gemini/config/skills ~/.claude/skills ~/.codex/skills ~/.config/opencode/skills; do
     mkdir -p "$d"
     ln -sfn ~/Projects/chrome-cdp-live "$d/chrome-cdp-live"
   done
   ```
4. Start the persistent daemon:
   - **Linux with systemd:**
     ```bash
     mkdir -p ~/.config/systemd/user
     cp ~/Projects/chrome-cdp-live/systemd/chrome-cdp-live-daemon.service ~/.config/systemd/user/
     # Edit ExecStart if `which node` is not /usr/bin/node or repo path differs
     systemctl --user daemon-reload
     systemctl --user enable --now chrome-cdp-live-daemon.service
     ```
   - **macOS / non-systemd Linux:**
     ```bash
     nohup node ~/Projects/chrome-cdp-live/scripts/chrome-cdp-live-daemon.mjs >/tmp/chrome-cdp-live-daemon.log 2>&1 &
     ```

## Enable Remote Debugging in Chrome

1. Open `chrome://inspect/#remote-debugging` in Chrome (or Chromium / Brave).
2. Tick **Allow remote debugging for this browser instance**.
3. Verify the daemon can connect (click **Allow** if Chrome shows a confirmation popup on first connect):
   ```bash
   chrome-cdp-live daemon status
   chrome-cdp-live tabs
   ```
4. If Chrome isn't reachable, run the built-in diagnostic:
   ```bash
   ~/Projects/chrome-cdp-live/scripts/chrome-check.sh
   ```

`chrome-cdp-live` reads `DevToolsActivePort` dynamically (never hardcodes port `9222`), checking Chrome, Chromium, Chrome Beta, and Brave automatically. Override with `CHROME_USER_DATA_DIR`, `CHROME_CDP_URL`, or `CHROME_CDP_PORT` if needed.

## Optional: Local GPU Decision Model (Ollama)

For `decide`, `triage-net`, and `check` (single-forward-pass routing, API relevance ranking, and yes/no checks using 0 cloud tokens):

- **Install Ollama:**
  - Arch Linux (NVIDIA CUDA): `sudo pacman -S ollama-cuda && sudo systemctl enable --now ollama`
  - Other Linux: `curl -fsSL https://ollama.com/install.sh | sh`
- **Pull the default model:**
  ```bash
  ollama pull tev1:0.8b
  ```
- **Hardware / VRAM notes (tested on laptop RTX 3050 Ti, 4 GB VRAM):**
  - `tev1:0.8b` is **833 MB** on disk, uses **~1.3 GB VRAM** (`100% GPU`, 8,192 context), and runs in **~26–42 ms** per decision.
  - 4B Q4 models (e.g. `kev:4b-q4_k_m`, 2.7 GB) spill onto CPU/RAM on 4 GB VRAM cards (`~4.7 GB` total at `num_ctx=2048`) and are significantly slower.
  - **Avoid MLX-only tags on Linux/Windows:** tags like `pplx-decider-flash:4b` and `strands-decider:2b` on Ollama require Apple Silicon's MLX runtime and will fail on CUDA/CPU machines.
- Override host or model anytime with `OLLAMA_HOST` and `CHROME_CDP_DECIDE_MODEL`.

## Sandbox Behavior

Because the daemon listens on the local Unix socket `~/.local/state/chrome-cdp-live/daemon.sock` (not TCP), coding agents run `chrome-cdp-live` **sandboxed by default** (`BypassSandbox: false`) with zero approval prompts (~40 ms warm per call) whenever the workspace includes `~`. Only fall back to unsandboxed execution if the socket is blocked (e.g. workspace outside `~`, `CHROME_CDP_DIRECT=1`, or `systemctl --user`).

## Key Features (API Reverse Engineering & Automation)

- **Full raw HTTP wire capture (`*ExtraInfo` + redirects):** merges `Network.requestWillBeSentExtraInfo` (real `Cookie` / `HttpOnly` cookies) and `Network.responseReceivedExtraInfo` (real `Set-Cookie` headers + `blockedCookies`), preserving redirect hops with distinct `[#seq]` IDs. Nothing is hidden or redacted by default.
- **1,000-request ring buffer + `--limit`:** keeps the last 1,000 requests per watched tab (`MAX_NETWORK_BUF = 1000`) so noisy SPA asset loads don't evict early auth/token requests. Pass `--limit <n>` to `events network` when you only want the most recent lines.
- **Eager body & `postData` caching (survives navigation):** automatically caches `XHR`, `Fetch`, `Document`, `EventSource`, and `Other` response bodies (and omitted POST bodies) in daemon RAM on `loadingFinished` using a bounded LRU (`1 MB` max per body, `25 MB` total per tab). `req <seq>` reads from cache first (`(cached)`) so OAuth/login bodies don't vanish after redirects.
- **Request `initiator` JS call stack:** captures Chrome's `params.initiator` (type, script URL, line/column, and up to 8 stack frames incl. async parents) on every request and prints it in `req <seq>` to locate code that signs headers or builds payloads.
- **Opt-in cross-origin iframes & Workers (`watch --frames`):** attaches to `iframe`, `worker`, `shared_worker`, and `service_worker` child targets (`waitForDebuggerOnStart: false` so pages never pause), tags their traffic (`[iframe]`, `[service_worker]`, etc.), and safely ignores child detaches so closing an iframe never drops the parent watcher.
- **WebSocket frame capture:** buffers raw sent/received WS frames (`events ws`, `tail ws`), keyed per session to avoid ID collisions.
- **`--curl` export:** `chrome-cdp-live -t <tab> req <seq> --curl` exports a runnable `curl` command with real headers, `Cookie`, `Authorization`, and `--data-raw`.
- **Auto-watch & DOM diffs:** `snapshot` and `--diff` auto-watch silently (no overlay). Append `--diff` to `click`, `type`, `key`, `select`, or `nav` for compact `+ / ~ / -` diffs plus new console/HTTP errors.
- **Event-driven waits:** `wait --network-idle [ms]`, `wait --response <substr>`, `wait --url <substr>`, `wait --console <substr>`.
- **Opt-in visual cursor overlay:** `watch --overlay` enables the Shadow-DOM cursor ripple, status pill, and `Stop` / double-`Esc` preemption (physical mouse movement never pauses).
- **Local decision model:** `decide`, `triage-net`, and `check` via Ollama `/v1/systemone`.

## What's Included

- `install.sh` — portable installer (`--dry-run`, `--no-systemd`)
- `scripts/chrome-cdp-live.mjs` — CLI client (`chrome-cdp-live`)
- `scripts/chrome-cdp-live-daemon.mjs` — persistent Unix-socket multiplexer, watcher, LRU body cache, and child-target manager
- `scripts/chrome-cdp-live-overlay.mjs` — opt-in Shadow-DOM visual cursor/highlight overlay & preemption detector
- `scripts/chrome-cdp-live-decide.mjs` — local System-One decision-model client (Ollama `/v1/systemone`, default `tev1:0.8b`)
- `scripts/chrome-check.sh` — browser reachability check
- `systemd/chrome-cdp-live-daemon.service` — user systemd unit template
- `bench/compare.mjs`, `bench/compare-real.mjs`, `bench/test-decide.mjs` — benchmarks & unit tests
- `SKILL.md` & `references/cdp-reference.md` — agent skill docs & recipes

## Updating, Troubleshooting & Uninstalling

### Update
```bash
cd ~/Projects/chrome-cdp-live
git pull
systemctl --user restart chrome-cdp-live-daemon.service
```

### Troubleshooting
- **Daemon not connected / Chrome restarted:** `chrome-cdp-live daemon reconnect` (or `systemctl --user restart chrome-cdp-live-daemon.service`).
- **Logs:** `journalctl --user -u chrome-cdp-live-daemon.service -n 50 --no-pager`
- **Test Ollama decision client offline:** `node bench/test-decide.mjs`
- **Check Chrome debugging port:** `./scripts/chrome-check.sh`
- **Bypass daemon for one command:** `CHROME_CDP_DIRECT=1 chrome-cdp-live tabs`
- **Note on `bench/compare.mjs`:** compares against a baseline `chrome-cdp` repo (`BASE_CHROME_CDP`) which is optional; if not present, use `node bench/test-decide.mjs` or test `chrome-cdp-live` directly.

### Uninstall
```bash
systemctl --user disable --now chrome-cdp-live-daemon.service
rm -f ~/.config/systemd/user/chrome-cdp-live-daemon.service
systemctl --user daemon-reload
rm -f ~/.local/bin/chrome-cdp-live
rm -f ~/.agents/skills/chrome-cdp-live \
      ~/.gemini/config/skills/chrome-cdp-live \
      ~/.claude/skills/chrome-cdp-live \
      ~/.codex/skills/chrome-cdp-live \
      ~/.config/opencode/skills/chrome-cdp-live
```
