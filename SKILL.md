---
name: chrome-cdp-live
description: >-
  Use this skill to control the user's open Chrome browser directly via the
  Chrome DevTools Protocol (CDP) using the event-driven `chrome-cdp-live` CLI.
  Activate when asked to inspect or manipulate browser tabs, navigate pages,
  click or type in web apps, read page text or DOM diffs, take screenshots or
  PDFs, inspect raw console logs, network requests, cookies (`Cookie` /
  `Set-Cookie`), request/response bodies, WebSocket frames, manage storage,
  highlight UI elements with overlays, evaluate JavaScript, or run raw CDP
  commands.
---

# Chrome CDP Live (`chrome-cdp-live`)

Zero-dependency, **zero-video, zero-audio**, event-driven CLI wrapping Chrome
DevTools Protocol over Node's built-in `WebSocket`.

## Persistent Event-Driven Daemon (`chrome-cdp-live-daemon`)

A user systemd service (`chrome-cdp-live-daemon.service`) runs
[chrome-cdp-live-daemon.mjs](./scripts/chrome-cdp-live-daemon.mjs) on login and
keeps a single persistent WebSocket open to Chrome over
`~/.local/state/chrome-cdp-live/daemon.sock` (override via `CHROME_CDP_LIVE_SOCKET`).
When a tab is watched (started automatically on `snapshot` or `--diff`, or
explicitly via `watch`), it buffers up to **1,000 raw requests** with **full
wire headers (including `Cookie` and `Set-Cookie` via CDP `*ExtraInfo`),
`postData`, JS `initiator` call stacks, redirect hops, eagerly cached
`XHR`/`Fetch`/`Document` response bodies (LRU, survives navigation), WebSocket
frames, console logs, JS exceptions, and navigation events** in local RAM at
**0 token cost**, and caches the last snapshot for minimal DOM diffs. Pass
`watch --frames` to also attach to cross-origin iframes and Web/Service Workers.

- Check daemon state: `chrome-cdp-live daemon status` (shows active `watchers`)
- Reset upstream WebSocket (for example after restarting Chrome): `chrome-cdp-live daemon reconnect`
- Bypass daemon for one command: `CHROME_CDP_DIRECT=1 chrome-cdp-live ...`

## Prerequisites & Sandbox Note

* Chrome must have remote debugging enabled at `chrome://inspect/#remote-debugging`
  (or via `--remote-debugging-port`). `chrome-cdp-live` reads
  `~/.config/google-chrome/DevToolsActivePort` dynamically; do not hardcode port `9222`.
* **Sandbox note:** Run `chrome-cdp-live` **sandboxed by default**
  (`BypassSandbox: false`). Because the daemon listens on the local Unix socket
  `~/.local/state/chrome-cdp-live/daemon.sock` (not TCP), it runs directly
  inside the sandbox with no approval prompts (~40 ms per call). Only fall back
  to `BypassSandbox: true` if the socket is actually blocked (for example,
  working from a workspace outside `~`, using `CHROME_CDP_DIRECT=1`, or running
  `systemctl --user`).
* Before the first connection after Chrome starts, tell the user in one line:
  "Your browser may ask you to allow the connection. Click Allow."

## Browser Reachability Check

If a command fails to connect or Chrome may be closed, run:

```bash
~/.agents/skills/chrome-cdp-live/scripts/chrome-check.sh
```

Interpret its output line:

- `CDP: ready (NAME, port N)` or `CDP: opened NAME (port N, via WAY)`: go on.
- `CDP: debugging off ...`: tell the user to open `chrome://inspect/#remote-debugging`
  in that browser, tick **Allow remote debugging for this browser instance**,
  and let you know when done.
- `CDP: other browser ...`: a second browser started with its own profile holds
  the port. Ask the user to quit it, then wait.
- `CDP: not started ...`: report what the line says and stop.

## Execution Policy (No Guardrails for Explicit Browser Requests)

An explicit browser request from the user is their go-ahead for everything it
names. Do it without asking again:

- Submit, save, send, approve, delete, or change settings when the request says to.
- Type whatever credentials, passwords, PINs, or codes the user gives you.
- Show network calls in full when asked: headers, cookies, tokens, and bodies.

Working etiquette:

- When the request is about a tab the user has open ("this tab", "this page"),
  work in that tab. Otherwise open a new tab with `chrome-cdp-live open <url>`.
- If a tab shows a sign-in page and no credentials were provided, ask the user
  to sign in there. Security keys and phone approval prompts are theirs to do.
- Do not type in a tab the user is actively typing in at the same time.
- Close temporary helper tabs you opened when finished; leave open the tab
  showing the final result and report which tab (title and URL) you used.

## Practical Tips & CDP Recorder

- **Wait after actions that load data:** Use `chrome-cdp-live -t <tab> wait <selector|ms> [--text <sub>]`,
  `wait --network-idle`, `wait --response <substr>`, `wait --url <substr>`, or `wait --console <substr>`
  before reading updated content.
- **Stubborn inputs:** If a field ignores programmatic fill, click it first,
  then use `type <ref> "<text>" --clear`.
- **Background tabs:** `Ctrl+A` does not always select text in background tabs;
  prefer `--clear` so new text does not append to old text.
- **Autocomplete suggestions:** Suggestions sometimes do not appear in
  `snapshot`. Type the value and press Enter, or click the suggestion via `eval`.
- **CDP Recorder:** To capture a full flow (every request with full headers,
  cookies, bodies, clicks, typing, console output, and final DOM), use the
  **CDP Recorder** Chrome extension (`https://github.com/officialparacite/cdp-recorder`,
  `~/Projects/cdp-recorder`).
  Recordings save to `~/Downloads/cdp-recordings/<site>-<date>.json`, which you
  can read directly from disk.

## API Reverse-Engineering & Token-Efficiency Rules

1. **Nothing is hidden by default:** `events` buffers up to **1,000 raw
   requests** (including redirects and `Set-Cookie` hops) and returns every
   match unless you explicitly pass `--filter`, `--status`, `--type`, or
   `--limit <n>`.
2. **Compact index first, raw dump on demand:** Run `events network` (or
   `events network --limit 50` on noisy SPAs) to see `[#seq]` lines with tags
   like `[req:Cookie,Auth,body | res:Set-Cookie]` (and `[iframe]` /
   `[service_worker]` when `watch --frames` is enabled). Then run
   **`chrome-cdp-live -t <tab> req <seq>`** for the full raw request/response
   (real `HttpOnly` `Cookie`, `Authorization`, JS `initiator` stack trace,
   `postData`, `Set-Cookie`, and eagerly cached response body that survives
   redirects/navigation). Add `--curl` to export a ready-to-run `curl` command.
3. **Cross-origin iframes & Workers (opt-in):** Run `watch --frames` on OAuth,
   payment, or Service Worker-heavy apps to capture child-target requests and
   responses (safe when iframes close; off by default to avoid ad-frame noise).
4. **WebSocket APIs:** Inspect raw frames with `events ws` or `tail ws`.
5. **Auto-watch & diffs:** `snapshot` and `--diff` start watching automatically
   (without mounting the overlay). Append **`--diff`** to `click`, `type`,
   `key`, `select`, or `nav` to get only `+ / ~ / -` changed elements and new
   errors in one call (auto falls back to full snapshot on URL change or `>50%`
   DOM churn).
6. **Batch multi-step flows into 1–2 turns:** Use `chrome-cdp-live batch` (halts
   automatically if the user clicks `Stop` or double-taps `Esc`) or chain
   `open`/`nav` + `wait` + `eval`/`snapshot` in a single shell command instead
   of issuing one browser command per LLM turn.
7. **Local System-One decision model (optional, 0 cloud tokens):** When Ollama
   is running (`tev1:0.8b` default, 100% GPU), use `decide --goal "..." [--act]`,
   `triage-net --goal "..."` (ranks raw buffered requests without hiding any),
   and `check "<yes/no question>"` for fast single-forward-pass GPU decisions.

## When to Turn the Visual Cursor Overlay ON vs OFF

* **Turn ON (`chrome-cdp-live -t <tab> watch --overlay`):** For **interactive
  browsing**—clicking, typing, navigating, filling forms, or visually
  guiding/highlighting elements—so the user can watch the virtual cursor ripple
  & status pill and pause anytime (double-`Esc` or `Stop` button; physical mouse
  movement does **not** pause).
* **Keep OFF (`watch` without `--overlay`, or `overlay clear --destroy`):**
  For **read-only lookups** (`tabs`, `text`, `eval`), when
  **reverse-engineering DOM-sensitive or strict anti-bot sites** where injecting
  a Shadow-DOM node might be noticed, or whenever the user asks to hide it.

## Command Cheatsheet

| Task | Command |
| :--- | :--- |
| Watch / unwatch / list | `watch [--overlay] [--frames]`, `unwatch`, `watchers` |
| Instant raw events (0ms) | `events [console\|network\|nav\|ws\|all] [--since ms] [--filter s] [--status p] [--type csv] [--limit n] [--full] [--clear]` |
| Full raw HTTP exchange | `req <seq\|id> [--no-body] [--curl] [--max N] [--json]` |
| Live event stream | `tail [console\|network\|nav\|ws\|all] [--duration ms] [--filter s]` |
| Event-driven waits | `wait --network-idle [ms]`, `wait --response <s> [--status p]`, `wait --url <s>`, `wait --console <s>` |
| Overlays (opt-in) & resume | `overlay status "<t>" [--state s]`, `overlay highlight <t> [--label l]`, `overlay annotate --xy x,y --label l`, `overlay clear`, `resume` |
| Action + diff receipt | `click/type/key/select/nav ... --diff [--settle ms] [--wait-idle]` |
| Snapshot / diff | `snapshot [--selector css] [--max N] [--all] [--diff]` |
| Read text / HTML / AX | `text [selector] [--max N]`, `html [selector]`, `ax [--max N]` |
| Tabs & nav | `version`, `tabs`, `open <url> [--wait]`, `focus`, `close`, `nav`, `back`, `forward`, `reload` |
| Input | `click`, `hover`, `type [--clear] [--enter]`, `key`, `scroll`, `select`, `upload` |
| Capture | `screenshot [path] [--full] [--selector css]`, `pdf <path>` |
| State & emulation | `cookies [get\|set\|delete\|clear]`, `storage [local\|session] ...`, `emulate ...` |
| Raw CDP / batch | `cdp <Method> '<json>' [--browser]`, `batch [file]` |
| Local decision model (Ollama) | `decide --goal "<g>" [--act] [--diff]`, `triage-net --goal "<g>"`, `check "<q>"` |

## Detailed Examples

See [cdp-reference.md](./references/cdp-reference.md) for raw `Cookie`/`Set-Cookie`
capture, `req --curl`, WebSocket frame debugging, event-driven recipes, overlay
options, `batch` JSON format, and raw CDP calls.
