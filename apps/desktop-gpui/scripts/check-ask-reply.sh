#!/bin/sh
# Typing in an ask's window reaches its Reply field, with the ask's live view on the card (a page
# in the window, which once left AppKit's keys on the window itself, where each one beeped).
# A quiet copy (nothing reaches the core) against this Mac's core, a fixture ask in its own window,
# a stand-in page for the live view; Reply opened, then words typed as the keyboard sends them.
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
id=i-check-reply
SWITCH_GPUI_QUIET=1 SWITCH_GPUI_QUIT=1 SWITCH_GPUI_SHOT="$work/shots" \
  SWITCH_GPUI_TEST_PORTAL="http://127.0.0.1:$port/portal.html" \
  SWITCH_GPUI_PAGES="fixture:$here/fixtures/ask-reply.json,ask:$id,reply:$id,key:nsv:text:hello,expect-reply:$id:hello" \
  "$TARGET/debug/switch-gpui" >"$work/log" 2>&1 &
app=$!
i=0
until grep -q '^expect: ' "$work/log" || [ $i -ge 180 ]; do sleep 1; i=$((i + 1)); done
grep '^expect: ' "$work/log" || { echo "expect: failed, no answer in 180 s"; tail -20 "$work/log"; exit 1; }
grep -q '^expect: ok' "$work/log"
