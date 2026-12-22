#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=0
NO_SYSTEMD=0

for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    --no-systemd)
      NO_SYSTEMD=1
      ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [--dry-run] [--no-systemd]

Installs chrome-cdp-live on this machine:
  - Checks Node.js >= 22
  - Sets executable bits on scripts
  - Symlinks ~/.local/bin/chrome-cdp-live
  - Symlinks the skill into agent skill directories
  - Generates and starts the user systemd daemon service (unless --no-systemd)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (use --help for usage)" >&2
      exit 1
      ;;
  esac
done

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run]'
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is not installed. Install Node.js >= 22 and re-run ./install.sh." >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
NODE_VER="$("$NODE_BIN" -v)"
if ! "$NODE_BIN" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'; then
  echo "Error: Node.js >= 22 is required (found $NODE_VER at $NODE_BIN)." >&2
  exit 1
fi

echo "Repo: $REPO_DIR"
echo "Node: $NODE_BIN ($NODE_VER)"
[[ "$DRY_RUN" -eq 1 ]] && echo "Mode: dry-run (no files or services will be modified)"

# 1. Executable bits
run chmod +x \
  "$REPO_DIR/scripts/chrome-cdp-live.mjs" \
  "$REPO_DIR/scripts/chrome-cdp-live-daemon.mjs" \
  "$REPO_DIR/scripts/chrome-check.sh"

# 2. CLI symlink
BIN_DIR="$HOME/.local/bin"
run mkdir -p "$BIN_DIR"
run ln -sfn "$REPO_DIR/scripts/chrome-cdp-live.mjs" "$BIN_DIR/chrome-cdp-live"

# 3. Agent skill symlinks
SKILL_DIRS=(
  "$HOME/.agents/skills"
  "$HOME/.gemini/config/skills"
  "$HOME/.claude/skills"
  "$HOME/.codex/skills"
  "$HOME/.config/opencode/skills"
)
for dir in "${SKILL_DIRS[@]}"; do
  run mkdir -p "$dir"
  run ln -sfn "$REPO_DIR" "$dir/chrome-cdp-live"
done

# 4. Persistent user systemd daemon
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/chrome-cdp-live-daemon.service"
SERVICE_CONTENT="[Unit]
Description=Persistent Chrome CDP Live Event-Driven Daemon
After=graphical-session.target

[Service]
Type=simple
ExecStart=${NODE_BIN} ${REPO_DIR}/scripts/chrome-cdp-live-daemon.mjs
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target"

if [[ "$NO_SYSTEMD" -eq 1 ]]; then
  echo "Skipping systemd setup (--no-systemd)."
  echo "To run the daemon manually:"
  echo "  nohup \"$NODE_BIN\" \"$REPO_DIR/scripts/chrome-cdp-live-daemon.mjs\" >/tmp/chrome-cdp-live-daemon.log 2>&1 &"
elif command -v systemctl >/dev/null 2>&1; then
  run mkdir -p "$SERVICE_DIR"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] write $SERVICE_FILE:"
    printf '%s\n' "$SERVICE_CONTENT" | sed 's/^/  /'
  else
    printf '%s\n' "$SERVICE_CONTENT" > "$SERVICE_FILE"
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] systemctl --user daemon-reload"
    echo "[dry-run] systemctl --user enable --now chrome-cdp-live-daemon.service"
  elif systemctl --user daemon-reload && systemctl --user enable --now chrome-cdp-live-daemon.service; then
    echo "Daemon service enabled and started: chrome-cdp-live-daemon.service"
  else
    echo "Warning: systemctl --user failed (no active user bus?). Service written to $SERVICE_FILE."
    echo "Run manually when ready:"
    echo "  systemctl --user daemon-reload && systemctl --user enable --now chrome-cdp-live-daemon.service"
  fi
else
  echo "systemd (systemctl) not found; start the daemon manually:"
  echo "  nohup \"$NODE_BIN\" \"$REPO_DIR/scripts/chrome-cdp-live-daemon.mjs\" >/tmp/chrome-cdp-live-daemon.log 2>&1 &"
fi

# 5. PATH check
case ":${PATH}:" in
  *":$BIN_DIR:"*)
    ;;
  *)
    echo
    echo "NOTE: $BIN_DIR is not in your PATH. Add this to your shell profile (~/.bashrc, ~/.zshrc, etc.):"
    echo "  export PATH=\"\$HOME/.local/bin:\$PATH\""
    ;;
esac

cat <<'EOF'

Next steps:
  1. In Chrome (or Chromium/Brave), open:
       chrome://inspect/#remote-debugging
     and enable "Allow remote debugging for this browser instance".
  2. Verify the connection (click "Allow" in Chrome on the first connect):
       chrome-cdp-live daemon status
       chrome-cdp-live tabs
  3. (Optional) Local GPU decision model via Ollama (0 cloud tokens):
       - Arch Linux (NVIDIA): sudo pacman -S ollama-cuda && sudo systemctl enable --now ollama
       - Other Linux:         curl -fsSL https://ollama.com/install.sh | sh
       - Pull default model:  ollama pull tev1:0.8b
       Note: tev1:0.8b is 833 MB (~1.3 GB VRAM, 100% GPU on 4 GB cards).
       Avoid MLX-only tags (pplx-decider-flash:4b, strands-decider:2b) on Linux/Windows.
EOF
