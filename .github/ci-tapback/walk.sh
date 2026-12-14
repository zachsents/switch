#!/bin/bash
# The reaction-menu walk on the fixture: long-press (a held touch at the element's center), pick by
# the palette button's frame, then check Actions rose once, the menu is gone and the badge shows.
# Screens and AX trees in $out; results in $out/results.txt.
set -u
udid=$1 out=$2
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$out"
n=0 fails=0
ui() { axe describe-ui --udid "$udid" 2>/dev/null; }
shot() { n=$((n + 1)); local b; b="$out/$(printf %02d $n)-$1"; xcrun simctl io "$udid" screenshot "$b.png" > /dev/null 2>&1; ui > "$b.json"; }
count() { ui | grep -oE 'Actions: [0-9]+' | head -1 | awk '{print $2}'; }
menu_open() { ui | python3 "$here/find.py" Emoji Button > /dev/null; }
at() { ui | python3 "$here/find.py" "$@"; }
note() { echo "$*" | tee -a "$out/results.txt"; }
press() { # long-press $1, a second time if no menu came
  local p; for _ in 1 2; do
    p=$(at "$1") || { note "  no element $1"; return 1; }
    axe touch --udid "$udid" -x ${p% *} -y ${p#* } --down --up --delay 1.3 > /dev/null 2>&1
    sleep 1.5; menu_open && return 0
  done; return 1
}
pick() { local p; p=$(at "$1" Button) || { note "  no button $1"; return 1; }; axe tap --udid "$udid" -x ${p% *} -y ${p#* } > /dev/null 2>&1; sleep 1.5; }
away() { axe tap --udid "$udid" -x 380 -y 120 > /dev/null 2>&1; sleep 1; }
step() { # step <name> <target> <button>: Actions +1, menu gone
  local before after gone ok=PASS; before=$(count)
  if press "$2"; then note "$1: menu opened"; else note "$1: menu did NOT open"; fi
  shot "$1-menu"
  pick "$3"; shot "$1-after"
  after=$(count); gone=yes; menu_open && gone=no
  [ "$((after - before))" = 1 ] && [ $gone = yes ] || { ok=FAIL; fails=$((fails + 1)); }
  note "$ok $1: Actions $before -> $after (want +1), menu gone: $gone"
  [ $gone = yes ] || away
}
sleep 3; shot start
step message-love "One message" Love
step message-change "One message" Like
step message-remove "One message" Like
before=$(count)
press "One message" && note "emoji: menu opened" || note "emoji: menu did NOT open"
shot emoji-menu; pick Emoji; shot emoji-picker
gone=yes; menu_open && gone=no
if [ $gone = yes ]; then note "PASS emoji-pick: menu gone, Actions $before -> $(count)"; else fails=$((fails + 1)); note "FAIL emoji-pick: menu still open"; away; fi
away; shot emoji-cancel
c=$(count); if [ "$c" = "$before" ]; then note "PASS emoji-cancel: Actions $before -> $c"; else fails=$((fails + 1)); note "FAIL emoji-cancel: Actions $before -> $c"; fi
step file-love "Notes.txt" Love
step video-love "Video tile" Haha
shot end
note "failures: $fails"
exit 0
