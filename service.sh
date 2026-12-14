#!/bin/bash
# Runs the tutor server as a macOS login item (a LaunchAgent): it starts at login,
# comes back if it crashes, and restarts itself whenever a file under src/ changes.
#
#   ./service.sh install     set it up and start it (rerun after moving the repo or changing node)
#   ./service.sh uninstall   stop it and remove the login item
#   ./service.sh start|stop|restart|status|logs
set -euo pipefail

LABEL="local.tutor.server"
ROOT="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
TUTOR_DIR="${TUTOR_HOME:-$HOME/.tutor}"
LOG="$TUTOR_DIR/server.log"
PORT="${TUTOR_PORT:-7337}"
TARGET="gui/$(id -u)/$LABEL"

die() { echo "service.sh: $*" >&2; exit 1; }
loaded() { launchctl print "$TARGET" >/dev/null 2>&1; }
healthy() { curl -fs -m 1 "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; }

wait_healthy() {
  for _ in $(seq 1 50); do
    healthy && { echo "running on http://127.0.0.1:$PORT"; return 0; }
    sleep 0.1
  done
  die "it didn't come up; see $LOG"
}

env_entry() { # only pass settings that are set now
  local v="${!1:-}"
  [ -n "$v" ] && printf '    <key>%s</key><string>%s</string>\n' "$1" "$v"
  return 0
}

install() {
  local node
  node="$(command -v node)" || die "node isn't on PATH"
  command -v claude >/dev/null || die "claude isn't on PATH; the server needs it"
  mkdir -p "$(dirname "$PLIST")" "$TUTOR_DIR"

  # launchd starts with a bare PATH, so hand it the current one (node and claude live there).
  cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node</string>
    <string>--watch</string>
    <string>$ROOT/src/server.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
$(env_entry TUTOR_PORT)$(env_entry TUTOR_HOME)$(env_entry TUTOR_MODEL)
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
EOF

  loaded && launchctl bootout "$TARGET" 2>/dev/null || true
  # A server started by hand would hold the port: stop it first.
  if healthy; then
    curl -fs -m 2 -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$PORT/api/shutdown" >/dev/null || true
    for _ in $(seq 1 30); do healthy || break; sleep 0.1; done
    healthy && die "another server still holds port $PORT; stop it (tutor stop) and rerun"
  fi
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  echo "installed login item $LABEL"
  wait_healthy
}

case "${1:-}" in
  install) install ;;
  uninstall)
    loaded && launchctl bootout "$TARGET" || true
    rm -f "$PLIST"
    echo "removed login item $LABEL"
    ;;
  start)
    [ -f "$PLIST" ] || die "not installed; run ./service.sh install"
    if healthy; then :
    elif loaded; then launchctl kickstart -k "$TARGET" # loaded but stuck (e.g. port was busy)
    else launchctl bootstrap "gui/$(id -u)" "$PLIST"
    fi
    wait_healthy
    ;;
  stop)
    loaded && launchctl bootout "$TARGET" || true
    echo "stopped (starts again at next login; ./service.sh start to start now)"
    ;;
  restart)
    loaded || die "not running; ./service.sh start"
    launchctl kickstart -k "$TARGET"
    wait_healthy
    ;;
  status)
    if ! [ -f "$PLIST" ]; then echo "not installed"
    elif healthy; then echo "running on http://127.0.0.1:$PORT"
    elif loaded; then echo "loaded but not answering; see $LOG"
    else echo "installed, stopped"
    fi
    ;;
  logs) tail -n 50 -f "$LOG" ;;
  *) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
