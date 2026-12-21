---
name: chrome-cdp
description: >-
  Use this skill to control the user's open Chrome browser directly via the
  Chrome DevTools Protocol (CDP) using the event-driven `chrome-cdp` (live) CLI.
  Activate when asked to inspect or manipulate browser tabs, navigate pages,
  click or type in web apps, read page text or DOM diffs, take screenshots or
  PDFs, inspect live console logs or network requests, manage cookies/storage,
  highlight UI elements with overlays, evaluate JavaScript, or run raw CDP
  commands.
---

# Chrome CDP Live (`chrome-cdp`)

Zero-dependency, **zero-video, zero-audio**, event-driven CLI wrapping Chrome
DevTools Protocol over Node's built-in `WebSocket`.

## Persistent Event-Driven Daemon (`chrome-cdp-daemon`)

`chrome-cdp-daemon.mjs` keeps a single persistent WebSocket open to Chrome over
`~/.local/state/chrome-cdp-live/daemon.sock` (override via `CHROME_CDP_SOCKET`).
When you `watch` a tab, it buffers **console logs, JS exceptions, network
requests/statuses, and navigation events** in local RAM at **0 token cost** and
caches the last snapshot for minimal DOM diffs.

- Check daemon state: `chrome-cdp daemon status` (shows active `watchers`)
- Reset upstream WebSocket: `chrome-cdp daemon reconnect`
- Bypass daemon for one command: `CHROME_CDP_DIRECT=1 chrome-cdp ...`

## Token-Efficiency Rules

1. **Discover tabs & start watching:** Run `chrome-cdp tabs`, then
   `chrome-cdp -t <tab> watch` (add `--overlay` to show the status pill & Stop
   button).
2. **Read diffs, not full pages:** Run `snapshot` once to establish `@1, @2`
   refs, then append **`--diff`** to `click`, `type`, `key`, `select`, or `nav`
   to get the action result, only `+ / ~ / -` changed elements, and any new
   console/HTTP errors **in one call**. (`--diff` automatically falls back to a
   full snapshot on URL change or `>50%` DOM churn.)
3. **Read buffered events instead of sleeping:** Use `chrome-cdp -t <tab> events`
   (`console|network|nav|all`) for instant `0 ms` reads instead of
   `console --duration 3000`.
4. **Use event-driven waits:** Prefer `wait --network-idle`, `wait --response <substr>`,
   `wait --url <substr>`, or `wait --console <substr>` over blind `wait 1500`.
5. **Visual guidance (optional):** Use `overlay highlight <@ref|css> --label "..."`
   or `overlay annotate --xy x,y --label "..."` to point things out locally at
   zero token cost.
6. **Batch multi-step flows:** Use `chrome-cdp batch` to chain steps (halts
   automatically if the user triggers preemption via double-`Esc`, `Stop`, or
   moving the mouse while acting).

## Command Cheatsheet

| Task | Command |
| :--- | :--- |
| Watch / unwatch / list | `watch [--overlay]`, `unwatch`, `watchers` |
| Instant buffered events | `events [console\|network\|nav\|all] [--since ms] [--filter s] [--status p] [--clear]` |
| Live event stream | `tail [console\|network\|nav\|all] [--duration ms] [--filter s]` |
| Event-driven waits | `wait --network-idle [ms]`, `wait --response <s> [--status p]`, `wait --url <s>`, `wait --console <s>` |
| Overlays & resume | `overlay status "<t>" [--state s]`, `overlay highlight <t> [--label l]`, `overlay annotate --xy x,y --label l`, `overlay clear`, `resume` |
| Action + diff receipt | `click/type/key/select/nav ... --diff [--settle ms] [--wait-idle]` |
| Snapshot / diff | `snapshot [--selector css] [--max N] [--all] [--diff]` |
| Read text / HTML / AX | `text [selector] [--max N]`, `html [selector]`, `ax [--max N]` |
| Tabs & nav | `version`, `tabs`, `open <url> [--wait]`, `focus`, `close`, `nav`, `back`, `forward`, `reload` |
| Input | `click`, `hover`, `type [--clear] [--enter]`, `key`, `scroll`, `select`, `upload` |
| Capture | `screenshot [path] [--full] [--selector css]`, `pdf <path>` |
| State & emulation | `cookies [get\|set\|delete\|clear]`, `storage [local\|session] ...`, `emulate ...` |
| Raw CDP / batch | `cdp <Method> '<json>' [--browser]`, `batch [file]` |

## Detailed Examples

See [cdp-reference.md](./references/cdp-reference.md) for daemon configuration,
event-driven recipes, overlay options, `batch` JSON format, and raw CDP calls.
