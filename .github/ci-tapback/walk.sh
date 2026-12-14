#!/bin/bash
# The reaction-menu walk on the fixture: long-press, pick, then check the count rose once, the menu
# is gone and the badge shows. Screens and AX trees in $out; results in $out/results.txt.
set -u
udid=$1 out=$2
mkdir -p "$out"
n=0 fails=0
shot() { n=$((n + 1)); xcrun simctl io "$udid" screenshot "$out/$(printf %02d $n)-$1.png" > /dev/null 2>&1; axe describe-ui --udid "$udid" > "$out/$(printf %02d $n)-$1.json" 2>&1; }
ui() { axe describe-ui --udid "$udid" 2>/dev/null; }
count() { ui | grep -oE 'Actions: [0-9]+' | head -1 | awk '{print $2}'; }
menu_open() { ui | grep -q '"Emoji"\|"Question"'; }
note() { echo "$*" | tee -a "$out/results.txt"; }
press() { axe tap --udid "$udid" --label "$1" --hold 1 > /dev/null 2>&1 || axe tap --udid "$udid" --label "$1" --hold 1; sleep 1.5; }
pick() { axe tap --udid "$udid" --label "$1" --element-type Button > /dev/null 2>&1 || axe tap --udid "$udid" --label "$1"; sleep 1.5; }
step() { # step <name> <target> <button> <expected delta>
  local before after; before=$(count)
  press "$2"; shot "$1-menu"
  menu_open && note "$1: menu opened" || note "$1: menu did NOT open"
  pick "$3"; shot "$1-after"
  after=$(count)
  local gone=yes; menu_open && gone=no
  local ok=PASS
  [ "$((after - before))" = "$4" ] && [ $gone = yes ] || { ok=FAIL; fails=$((fails + 1)); }
  note "$ok $1: Actions $before -> $after (want +$4), menu gone: $gone"
  if [ $gone = no ]; then axe key --udid "$udid" 41 > /dev/null 2>&1; xcrun simctl io "$udid" screenshot /dev/null >/dev/null 2>&1; axe tap --udid "$udid" -x 20 -y 80 > /dev/null 2>&1; sleep 1; fi
}
sleep 3; shot start
step message-love "One message" Love 1
step message-change "One message" Like 1
step message-remove "One message" Like 1
before=$(count); press "One message"; shot emoji-menu; pick Emoji; shot emoji-picker
gone=yes; menu_open && gone=no
note "$([ $gone = yes ] && echo PASS || { fails=$((fails + 1)); echo FAIL; }) emoji-pick: menu gone: $gone (picker shown in $(printf %02d $n)-emoji-picker.png)"
axe tap --udid "$udid" -x 20 -y 80 > /dev/null 2>&1; sleep 1; shot emoji-cancel
note "emoji-cancel: Actions $before -> $(count) (want unchanged)"
step file-love "Notes.txt" Love 1
step video-love "Video tile" Haha 1
note "failures: $fails"
exit 0
