# `chrome-cdp` (live) Reference

Recipes for raw API reverse engineering (`Cookie`, `Set-Cookie`, `postData`,
response bodies, `--curl`, WebSocket frames), event-driven watchers, snapshot
diffs, opt-in overlays, preemption, batching, and raw CDP commands.

## Environment Overrides

* `CHROME_CDP_SOCKET` — Unix socket path (default `~/.local/state/chrome-cdp-live/daemon.sock`).
* `CHROME_CDP_DIRECT` — set to `1` to bypass the persistent daemon and connect directly.
* `CHROME_CDP_URL` — direct WebSocket endpoint override.
* `CHROME_CDP_PORT` — legacy HTTP discovery port (`http://127.0.0.1:<port>/json/version`).
* `CHROME_USER_DATA_DIR` — custom Chrome profile directory containing `DevToolsActivePort`.

## Raw API Reverse Engineering (`events`, `req`, `--curl`, `ws`)

Chrome strips `Cookie` and `Set-Cookie` from standard `requestWillBeSent` /
`responseReceived` events. `chrome-cdp-daemon.mjs` automatically merges
`Network.requestWillBeSentExtraInfo` and `Network.responseReceivedExtraInfo`
and preserves redirect hops with their own `[#seq]` IDs—nothing is hidden or
redacted.

```bash
# 1. Start watching (or just run snapshot / --diff to auto-watch)
chrome-cdp -t 0 watch

# 2. Interact with the site (click, type, nav), then list ALL buffered requests
chrome-cdp -t 0 events network

# Narrow ONLY when you want to
chrome-cdp -t 0 events network --type fetch,xhr
chrome-cdp -t 0 events network --filter /api/ --status 4

# 3. Inspect 100% raw request/response (Cookie, HttpOnly Set-Cookie, postData, body)
chrome-cdp -t 0 req 14
chrome-cdp -t 0 req 14 --json

# 4. Export as a reproducible curl command (preserves Cookie, Auth, headers, body)
chrome-cdp -t 0 req 14 --curl

# 5. Dump raw headers inline for every matching request
chrome-cdp -t 0 events network --filter /api/ --full

# 6. Inspect raw WebSocket frames (sent / received)
chrome-cdp -t 0 events ws
chrome-cdp -t 0 tail ws --duration 10000
```

## Snapshot Diffs & Combined Action Receipts

```bash
# Establish baseline (also auto-watches the tab without mounting the overlay)
chrome-cdp -t 0 snapshot

# Perform action, wait briefly for DOM settle, return compact diff + new errors in 1 call
chrome-cdp -t 0 click "@4" --diff
chrome-cdp -t 0 click "#save" --diff --settle 300
chrome-cdp -t 0 type "#search" "hello" --clear --enter --diff --wait-idle
```

Diff fallback rules:
* No prior snapshot cached -> full snapshot (`[full: initial]`)
* Page URL changed -> full snapshot (`[full: url changed]`)
* `>50%` of elements added/changed/removed -> full snapshot (`[full: >50% DOM changed]`)

## Event-Driven Waits

```bash
# Wait until no non-data network requests are inflight for 250ms
chrome-cdp -t 0 wait --network-idle 250

# Wait for a specific API response (checks buffer first, then subscribes live)
chrome-cdp -t 0 wait --response /api/items --status 2

# Wait for navigation or console message
chrome-cdp -t 0 wait --url /settings
chrome-cdp -t 0 wait --console "Item created"
```

## Opt-In Shadow-DOM Overlays & Preemption

No overlay or pointer is mounted unless you explicitly run `watch --overlay` or
an `overlay` subcommand:

```bash
chrome-cdp -t 0 watch --overlay
chrome-cdp -t 0 overlay status "Filling form..." --state acting
chrome-cdp -t 0 overlay highlight "#submit" --label "Click here" --color "#22c55e" --ttl 4000
chrome-cdp -t 0 overlay annotate --xy 240,120 --width 180 --height 44 --label "Target"
chrome-cdp -t 0 overlay clear
chrome-cdp -t 0 overlay clear --destroy
```

When `--overlay` is active on a watched tab:
* Double-tapping `Escape` (within 600 ms), clicking **Stop** on the status pill,
  or moving the physical mouse while state is `acting` immediately flags the tab
  as preempted.
* `chrome-cdp batch` checks preemption before each step and halts cleanly with
  `{ "stopped": true, "reason": "...", "results": [...] }`.
* Clear the pause flag with `chrome-cdp -t 0 resume`.

## Batch Mode (`batch`)

```bash
chrome-cdp -t 0 batch <<'EOF'
[
  { "cmd": "nav", "args": ["https://example.com"] },
  { "cmd": "wait", "args": ["h1"] },
  { "cmd": "text", "args": ["h1"] },
  { "cdp": "Runtime.evaluate", "params": { "expression": "document.title", "returnByValue": true } }
]
EOF
```

## Raw CDP Recipes (`cdp`)

```bash
chrome-cdp -t 0 cdp Performance.enable '{}'
chrome-cdp -t 0 cdp Performance.getMetrics '{}'
chrome-cdp cdp --browser Target.getTargets '{}'
chrome-cdp -t 0 cdp DOM.getDocument '{"depth":1}'
```
