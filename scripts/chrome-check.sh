#!/usr/bin/env bash
# chrome-check.sh: can the agent's browser tools reach the user's own browser?
#
# The chrome-devtools MCP server (chrome-devtools-mcp --autoConnect) connects to
# the Chromium or Google Chrome that runs with the user's normal profile, through
# the remote debugging server that chrome://inspect/#remote-debugging turns on.
# This script checks that server is up, opens the browser if it isn't running,
# and prints one line starting with "CDP:".
#
#   CDP: ready (NAME, port N)           The browser runs and is reachable.
#   CDP: opened NAME (port N, via WAY)  It wasn't running. It is now, and reachable.
#   CDP: debugging off ...              It runs, but remote debugging is off.
#   CDP: other browser ...              A browser with its own --user-data-dir holds the port.
#   CDP: not started ...                The browser didn't start, or none is installed.
#
# NAME is "Google Chrome" or "Chromium".
# Exit codes: 0 reachable, 2 debugging off, 3 other browser, 4 not started.
#
# Linux only. It uses bash, coreutils and /proc, and nothing else.
#
# Which browser, when both are installed: CDP_BROWSER=chrome or chromium says
# it. Without that, the word in the file "browser" beside this skill's SKILL.md
# says it (install.sh writes that file, so that this script and the MCP server
# mean the same browser). Without either: the one that runs with remote
# debugging on, Google Chrome first if both do.
#
# Settings (all optional; the tests use them, and so can an unusual setup):
#   CDP_BROWSER         chrome or chromium
#   CDP_CHROME_APP      the browser command itself, for one that is not found
#                       as google-chrome-stable, google-chrome, chromium or
#                       chromium-browser
#   CDP_CHROME_PROFILE  its profile folder (default: ~/.config/google-chrome or
#                       ~/.config/chromium)
#   CDP_CHROME_DESKTOP  its desktop file, for gtk-launch (default: looked up)
#   CDP_OPEN_WITH       the ways to open it, in order
#                       (default: "hyprctl gtk-launch systemd-run setsid")
#   CDP_WAIT            seconds to wait for the browser after opening it (20)
#   CDP_GRACE           seconds to wait for a browser that is still starting (5)
#   CDP_TEST_NO_OPEN=1  don't really open the browser
#   CDP_TEST_NO_FAMILY=1  (tests) know the browser's processes only by the
#                       exact command, not by where browsers are installed

WAIT="${CDP_WAIT:-20}"
GRACE="${CDP_GRACE:-5}"
CONFIG_HOME="${CHROME_CONFIG_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}}"
COMMANDS="google-chrome-stable google-chrome chromium chromium-browser"
case "$0" in
  */*) SKILL_DIR="${0%/*}/.." ;;
  *) SKILL_DIR=".." ;;
esac

# "chromium" or "chrome" for a known browser command, nothing for any other.
kind_of() {
  case "${1##*/}" in
    chromium | chromium-browser) echo chromium ;;
    google-chrome | google-chrome-stable) echo chrome ;;
  esac
}

# The profile folder a browser of kind $1 uses when it gets no --user-data-dir.
default_profile() {
  case "$1" in
    chromium) echo "$CONFIG_HOME/chromium" ;;
    chrome) echo "$CONFIG_HOME/google-chrome" ;;
  esac
}

canon() { realpath -m -- "$1" 2>/dev/null || printf '%s\n' "${1%/}"; }

# Is $1 (a process's argv[0] or its program file) the browser's main program?
is_browser() {
  [ -n "$1" ] || return 1
  if [ "$1" = "$APP" ] || [ "$1" = "$APP_REAL" ]; then return 0; fi
  [ -z "${CDP_TEST_NO_FAMILY:-}" ] || return 1
  case "$KIND" in
    chromium)
      # /usr/lib/chromium/chromium, /usr/lib/chromium-browser/chromium-browser ...
      case "${1##*/}" in
        chromium | chromium-browser | chrome) case "$1" in *chromium*) return 0 ;; esac ;;
      esac
      ;;
    chrome) case "$1" in */google/chrome/chrome) return 0 ;; esac ;;
  esac
  return 1
}

# One line "PID<TAB>FOLDER" for each main browser process of this user. FOLDER is
# its --user-data-dir, or empty when it has none. Helper processes (--type=...)
# are skipped.
#
# /proc/PID/cmdline normally holds the arguments with a NUL after each. Chromium
# and Chrome rewrite theirs into one string with spaces between the options, so
# both shapes are read.
browser_procs() {
  local d a0 comm arg dir helper count
  for d in /proc/[0-9]*; do
    [ -O "$d" ] || continue
    a0=""
    dir=""
    helper=0
    count=0
    while IFS= read -r -d '' arg; do
      [ -n "$arg" ] || continue
      count=$((count + 1))
      [ "$count" = 1 ] && a0="$arg"
      case "$arg" in
        --type=*) helper=1 ;;
        --user-data-dir=*) dir="${arg#--user-data-dir=}" ;;
      esac
    done 2>/dev/null <"$d/cmdline"
    [ -n "$a0" ] || continue
    if [ "$count" = 1 ] && [ "$a0" != "$APP" ] && [ "$a0" != "$APP_REAL" ]; then
      # One string. An option's value ends where the next option starts.
      case "$a0" in
        *' --type='*) helper=1 ;;
        *' --user-data-dir='*)
          dir="${a0#* --user-data-dir=}"
          dir="${dir%% --*}"
          ;;
      esac
      case "$a0" in
        "$APP "* | "$APP_REAL "*) a0="$APP" ;;
        *) a0="${a0%% *}" ;;
      esac
    fi
    [ "$helper" = 0 ] || continue
    if ! is_browser "$a0"; then
      # Started under another name? Then look at the program file, but only
      # for processes with a browser's name, so this stays quick.
      [ -n "$KIND" ] || continue
      comm=""
      { IFS= read -r comm <"$d/comm"; } 2>/dev/null
      case "$comm" in chromium | chromium-browse | chrome) ;; *) continue ;; esac
      is_browser "$(readlink "$d/exe" 2>/dev/null)" || continue
    fi
    case "$dir" in
      '' | /*) ;;
      *) dir="$(readlink "$d/cwd" 2>/dev/null)/$dir" ;;
    esac
    printf '%s\t%s\n' "${d#/proc/}" "$dir"
  done
}

# PIDs of the main browser processes. "normal" gives the ones on the profile
# this script checks, "other" the ones that run on another profile folder.
browser_pids() {
  local which="$1" pid dir
  browser_procs | while IFS=$'\t' read -r pid dir; do
    [ -n "$dir" ] || dir="$DEFAULT_PROFILE"
    case "$dir" in
      # In the one-string shape a page address can follow the folder.
      "$PROFILE "* | "$PROFILE_CANON "*) dir="$PROFILE" ;;
    esac
    if [ -z "$dir" ] || [ "$(canon "$dir")" = "$PROFILE_CANON" ]; then
      [ "$which" = normal ] && echo "$pid"
    else
      [ "$which" = other ] && echo "$pid"
    fi
  done
}

# The port in DevToolsActivePort (the browser writes it when its debugging
# server starts).
port_from_file() {
  local p=""
  [ -f "$PORT_FILE" ] || return 1
  { IFS= read -r p <"$PORT_FILE"; } 2>/dev/null
  case "$p" in '' | *[!0-9]*) return 1 ;; esac
  echo "$p"
}

# Does process $1 listen on TCP port $2? The kernel lists listening sockets in
# /proc/net/tcp and tcp6 (state 0A) with their inode numbers, and a process
# shows its sockets as /proc/PID/fd/N -> socket:[inode].
listens_on() {
  local pid="$1" hex f sl loc rem st q1 q2 q3 uid tmo ino rest inodes="" fds
  printf -v hex '%04X' "$2"
  for f in /proc/net/tcp /proc/net/tcp6; do
    [ -r "$f" ] || continue
    while read -r sl loc rem st q1 q2 q3 uid tmo ino rest; do
      [ "$st" = 0A ] && [ "${loc##*:}" = "$hex" ] && inodes="$inodes $ino"
    done <"$f"
  done
  [ -n "$inodes" ] || return 1
  fds=$(readlink /proc/"$pid"/fd/* 2>/dev/null)
  for ino in $inodes; do
    case $'\n'"$fds"$'\n' in *$'\n'"socket:[$ino]"$'\n'*) return 0 ;; esac
  done
  return 1
}

# Prints the port when a browser on the checked profile listens on the port in
# DevToolsActivePort. (The file can be left over from an earlier run, so the
# listener must match.)
reachable() {
  local port pid
  port=$(port_from_file) || return 1
  for pid in $(browser_pids normal); do
    if listens_on "$pid" "$port"; then
      echo "$port"
      return 0
    fi
  done
  return 1
}

# Prints the port when a browser on another profile folder listens on the port
# from DevToolsActivePort, or on 9222 (the port the remote debugging switch uses).
other_holds_port() {
  local others port pid
  others=$(browser_pids other)
  [ -n "$others" ] || return 1
  for port in $(port_from_file) 9222; do
    for pid in $others; do
      if listens_on "$pid" "$port"; then
        echo "$port"
        return 0
      fi
    done
  done
  return 1
}

# The browser's desktop file name without ".desktop", for gtk-launch.
desktop_file() {
  local ids id dir dirs
  if [ -n "${CDP_CHROME_DESKTOP:-}" ]; then
    echo "${CDP_CHROME_DESKTOP%.desktop}"
    return 0
  fi
  case "$KIND" in
    chromium) ids="chromium chromium-browser" ;;
    chrome) ids="google-chrome" ;;
    *) return 1 ;;
  esac
  IFS=: read -r -a dirs <<<"${XDG_DATA_HOME:-$HOME/.local/share}:${XDG_DATA_DIRS:-/usr/local/share:/usr/share}"
  for id in $ids; do
    for dir in "${dirs[@]}"; do
      if [ -f "$dir/applications/$id.desktop" ]; then
        echo "$id"
        return 0
      fi
    done
  done
  return 1
}

# Start the browser so that it is not a child of this shell: an agent's shell
# can be sandboxed, and a browser started inside it can fail to start or die
# with the shell. Tries what the system has, in order, and sets VIA to the way
# that worked. TRIED lists the ways it tried.
open_browser() {
  local way cmd lua out sig desktop v envs dirs
  printf -v cmd '%q' "$APP"
  TRIED=""
  for way in ${CDP_OPEN_WITH:-hyprctl gtk-launch systemd-run setsid}; do
    command -v "$way" >/dev/null 2>&1 || continue
    TRIED="${TRIED:+$TRIED, }$way"
    case "$way" in
      hyprctl)
        # Hyprland starts it, as it starts programs from a key binding.
        sig="${HYPRLAND_INSTANCE_SIGNATURE:-}"
        if [ -z "$sig" ]; then
          # Not set in this shell (over ssh, or a cleaned environment): use the
          # running Hyprland when there is exactly one.
          dirs=("${XDG_RUNTIME_DIR:-/run/user/$UID}"/hypr/*/)
          [ "${#dirs[@]}" = 1 ] && [ -d "${dirs[0]}" ] || continue
          sig="${dirs[0]%/}"
          sig="${sig##*/}"
        fi
        # A Hyprland with the Lua configuration (seen on 0.56) takes a Lua
        # call and refuses the older "exec CMD" without running anything. An
        # older Hyprland knows no dispatcher named like the Lua call. Each
        # answers "ok" to its own form.
        lua="${cmd//\\/\\\\}"
        lua="${lua//\"/\\\"}"
        out=$(HYPRLAND_INSTANCE_SIGNATURE="$sig" hyprctl dispatch "hl.dsp.exec_cmd(\"$lua\")" 2>/dev/null)
        if [ "$out" != ok ]; then
          out=$(HYPRLAND_INSTANCE_SIGNATURE="$sig" hyprctl dispatch exec "$cmd" 2>/dev/null)
        fi
        [ "$out" = ok ] || continue
        ;;
      gtk-launch)
        # The desktop starts it from its desktop file, as an app menu does.
        desktop=$(desktop_file) || continue
        gtk-launch "$desktop" </dev/null >/dev/null 2>&1 || continue
        ;;
      systemd-run)
        # The user's systemd starts it as a service of its own.
        envs=()
        for v in DISPLAY WAYLAND_DISPLAY XAUTHORITY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE; do
          [ -n "${!v:-}" ] && envs+=("--setenv=$v=${!v}")
        done
        systemd-run --user --quiet --collect "${envs[@]}" -- "$APP" </dev/null >/dev/null 2>&1 || continue
        ;;
      setsid)
        # A new session, so it doesn't end with this shell.
        setsid -f "$APP" </dev/null >/dev/null 2>&1 || continue
        ;;
      *) continue ;;
    esac
    VIA="$way"
    return 0
  done
  return 1
}

# Use browser command $1 from here on.
use_browser() {
  APP="$1"
  APP_REAL=$(canon "$APP")
  KIND=$(kind_of "$APP")
  case "$KIND" in
    chromium) NAME="Chromium" ;;
    chrome) NAME="Google Chrome" ;;
    *) NAME="${APP##*/}" ;;
  esac
  DEFAULT_PROFILE=$(default_profile "$KIND")
  PROFILE="${CDP_CHROME_PROFILE:-$DEFAULT_PROFILE}"
  PROFILE_CANON=$(canon "$PROFILE")
  PORT_FILE="$PROFILE/DevToolsActivePort"
}

# The installed browsers: FOUND gets one command for each kind, Google Chrome
# first, and KINDS their kinds.
find_browsers() {
  local c path kind
  FOUND=()
  KINDS=""
  for c in $COMMANDS; do
    path=$(command -v "$c" 2>/dev/null) || continue
    kind=$(kind_of "$c")
    case " $KINDS " in *" $kind "*) continue ;; esac
    KINDS="${KINDS:+$KINDS }$kind"
    FOUND+=("$path")
  done
}

# Pick the browser (see the top of this file). On failure PROBLEM says why.
choose_browser() {
  local path want=""
  KINDS=""
  if [ -n "${CDP_CHROME_APP:-}" ]; then
    use_browser "$CDP_CHROME_APP"
    return 0
  fi
  find_browsers
  if [ -n "${CDP_BROWSER:-}" ]; then
    want="$CDP_BROWSER"
  elif [ -f "$SKILL_DIR/browser" ]; then
    { read -r want <"$SKILL_DIR/browser"; } 2>/dev/null
  fi
  case "$want" in
    '') ;;
    chrome | chromium)
      for path in "${FOUND[@]}"; do
        if [ "$(kind_of "$path")" = "$want" ]; then
          use_browser "$path"
          return 0
        fi
      done
      PROBLEM="The browser to use is set to \"$want\" (CDP_BROWSER, or the file \"browser\" in the skill's folder), but that browser isn't installed."
      return 1
      ;;
    *)
      PROBLEM="The browser to use must be chrome or chromium, not \"$want\" (CDP_BROWSER, or the file \"browser\" in the skill's folder)."
      return 1
      ;;
  esac
  if [ "${#FOUND[@]}" = 0 ]; then
    PROBLEM="No Google Chrome or Chromium found (looked for: $COMMANDS)."
    return 1
  fi
  if [ "${#FOUND[@]}" -gt 1 ]; then
    # Both are installed: the one that is reachable now, else the one that
    # runs, else the one whose profile shows remote debugging was on once.
    for path in "${FOUND[@]}"; do
      use_browser "$path"
      reachable >/dev/null && return 0
    done
    for path in "${FOUND[@]}"; do
      use_browser "$path"
      [ -n "$(browser_pids normal)" ] && return 0
    done
    for path in "${FOUND[@]}"; do
      use_browser "$path"
      [ -f "$PORT_FILE" ] && return 0
    done
  fi
  use_browser "${FOUND[0]}"
}

if [ "$(uname -s)" != Linux ]; then
  echo "CDP: not started. This script is for Linux."
  exit 4
fi

if ! choose_browser; then
  echo "CDP: not started. $PROBLEM"
  exit 4
fi

if [ -z "$PROFILE" ]; then
  echo "CDP: not started. Don't know the profile folder of $APP. Set CDP_CHROME_PROFILE."
  exit 4
fi

# --which: print the picked browser and stop. Five lines: its command, its
# name, its profile folder, its kind (chrome, chromium or nothing) and the kinds
# that are installed. install.sh uses it, so both pick the same browser.
if [ "${1:-}" = "--which" ]; then
  printf '%s\n%s\n%s\n%s\n%s\n' "$APP" "$NAME" "$PROFILE" "$KIND" "$KINDS"
  exit 0
fi

HOW="In $NAME, open chrome://inspect/#remote-debugging and tick \"Allow remote debugging for this browser instance\"."
QUIT="Quit that browser (close its windows), then try again."

if port=$(reachable); then
  echo "CDP: ready ($NAME, port $port)"
  exit 0
fi

if [ -z "$(browser_pids normal)" ]; then
  if [ -n "${CDP_TEST_NO_OPEN:-}" ]; then
    echo "(test: would open $NAME)" >&2
    VIA="test"
  elif ! open_browser; then
    echo "CDP: not started. Couldn't start $NAME ($APP). Tried: ${TRIED:-nothing, none of the ways is on this system}. Open $NAME yourself, then try again."
    exit 4
  fi
  i=0
  while [ "$i" -lt "$WAIT" ]; do
    sleep 1
    i=$((i + 1))
    if port=$(reachable); then
      echo "CDP: opened $NAME (port $port, via $VIA)"
      exit 0
    fi
  done
  if [ -z "$(browser_pids normal)" ]; then
    echo "CDP: not started. $NAME didn't open within ${WAIT}s (started via $VIA). Open $NAME yourself, then try again."
    exit 4
  fi
  if port=$(other_holds_port); then
    echo "CDP: other browser on port $port. $NAME opened (via $VIA), but a $NAME started with its own --user-data-dir holds the port it needs. $QUIT"
    exit 3
  fi
  echo "CDP: debugging off. $NAME opened (via $VIA), but its remote debugging server didn't start within ${WAIT}s. $HOW"
  exit 2
fi

# The browser runs but isn't reachable yet. It may still be starting, so wait a little.
i=0
while [ "$i" -lt "$GRACE" ]; do
  sleep 1
  i=$((i + 1))
  if port=$(reachable); then
    echo "CDP: ready ($NAME, port $port)"
    exit 0
  fi
done

if port=$(other_holds_port); then
  echo "CDP: other browser on port $port. A $NAME started with its own --user-data-dir holds the port your $NAME needs. $QUIT"
  exit 3
fi

echo "CDP: debugging off. $NAME is running, but remote debugging is off. $HOW"
exit 2
