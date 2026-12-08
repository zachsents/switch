#!/bin/sh
# Typing in the main window's message box isn't taken by a live view (screen relay) that comes on
# screen while the box has the keys: the view's page focuses itself as it loads (and as it
# reconnects, or comes back on screen), which AppKit answered by taking the keys from the box and
# leaving them on the window, where each one beeped.
# A quiet copy (nothing reaches the core) against this Mac's core: Home's box focused, then an ask
# with a stand-in live view added to its chat, then words typed as the keyboard sends them.
# Needs the app's credential for the core on this Mac; run from apps/desktop-gpui.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
TARGET=${CARGO_TARGET_DIR:-target}
cargo build --features shot
work=$(mktemp -d)
trap 'kill $server $app 2>/dev/null || true; rm -rf "$work"' EXIT
cp "$here/fixtures/portal.html" "$work/portal.html"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
(cd "$work" && exec python3 -m http.server "$port" --bind 127.0.0.1 >/dev/null 2>&1) &
server=$!
SWITCH_GPUI_QUIET=1 SWITCH_GPUI_QUIT=1 SWITCH_GPUI_SHOT="$work/shots" \
  SWITCH_GPUI_TEST_PORTAL="http://127.0.0.1:$port/portal.html" \
  SWITCH_GPUI_PAGES="home,key:/,fixture:$here/fixtures/ask-reply.json,pause:3000,key:nsv:text:hello,expect-box:hello" \
  "$TARGET/debug/switch-gpui" >"$work/log" 2>&1 &
app=$!
i=0
until grep -q '^expect: ' "$work/log" || [ $i -ge 180 ]; do sleep 1; i=$((i + 1)); done
grep '^expect: ' "$work/log" || { echo "expect: failed, no answer in 180 s"; tail -20 "$work/log"; exit 1; }
grep -q '^expect: ok' "$work/log"
