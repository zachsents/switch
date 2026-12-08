#!/bin/sh
# Words selected in an ask copy with ⌘C and Edit ▸ Copy, in the chat and in the ask's window. In the
# chat, ⌘C was the column's copy, which knew nothing of an ask's own selection, and copied nothing.
# A quiet copy (nothing reaches the core) against this Mac's core: a fixture ask in Home's chat, a
# line of it dragged over and ⌘C pressed as the keyboard sends it; then the same in its window, and
# Edit ▸ Copy there. The pasteboard is emptied before each and put back after.
# Needs the app's credential for the core on this Mac; run from apps/desktop-gpui.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
TARGET=${CARGO_TARGET_DIR:-target}
[ -n "${SWITCH_GPUI_BIN:-}" ] || cargo build --features shot
bin=${SWITCH_GPUI_BIN:-$TARGET/debug/switch-gpui}
work=$(mktemp -d)
pbpaste >"$work/kept" 2>/dev/null || true
trap 'kill $app 2>/dev/null || true; pbcopy <"$work/kept"; rm -rf "$work"' EXIT
id=i-check-copy
want="Turn on Developer mode at the top right."
SWITCH_GPUI_QUIET=1 SWITCH_GPUI_QUIT=1 SWITCH_GPUI_SHOT="$work/shots" \
  SWITCH_GPUI_PAGES="home,fixture:$here/fixtures/ask-copy.json,key:clip-none,key:nsv:drag:357:645:700:645,key:nsv:key:cmd-c,expect-clip:$want,ask:$id,key:clip-none,key:nsv:drag:46:124:400:124,key:nsv:key:cmd-c,expect-clip:$want,key:clip-none,key:copy,expect-clip:$want" \
  "$bin" >"$work/log" 2>&1 &
app=$!
i=0
until [ "$(grep -c '^expect: ' "$work/log")" -ge 3 ] || [ $i -ge 180 ]; do sleep 1; i=$((i + 1)); done
grep '^expect: ' "$work/log" || { echo "expect: failed, no answer in 180 s"; tail -20 "$work/log"; exit 1; }
[ "$(grep -c '^expect: ok' "$work/log")" -eq 3 ]
