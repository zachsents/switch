#!/bin/sh
# The Mac's one iPhone simulator, shared by every task: one iOS runtime and one device
# ("Switch shared"), reused, never made per task. A runtime that's here is never downloaded again,
# and never deleted: a task that deleted one once it was done had the next download it again
# (7.7 GB, twice in a day on a Mac with a few GB free).
#
#   sh scripts/simulator.sh up     boots it (making it the first time) and prints its udid. The
#                                  caller's work (SWITCH_WORK) holds it until `down` or the work ends.
#   sh scripts/simulator.sh down   lets it go: once nothing holds it, it's shut down, and erased if
#                                  its data passed 3 GB.
#   sh scripts/simulator.sh udid   prints its udid without booting it.
#
# It refuses to make or boot one under 8 GB free (scripts/room.sh), and boots one only once the Mac
# has eased, with no other heavy job running and memory and swap calm (scripts/sim-gate.sh), waiting
# 10 min at most, then exiting 75: come back later then,
# never retry in a loop. With no iOS runtime here it downloads the newest only with 8 GB to spare after it. Up, it deletes what goes beyond one runtime
# and one device: older iOS runtimes and other simulators, each only while shut down.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
min_gb=${SWITCH_MIN_FREE_GB:-8}
runtime_gb=9
erase_gb=3
name="Switch shared"
dir=${SWITCH_DIR:-$HOME/.switch}/simulator
holders=$dir/holders
mkdir -p "$holders"

say() { printf 'simulator: %s\n' "$*" >&2; }

room() { sh "$here/room.sh" "$@"; }

case ${1:-} in
  up | down | udid | tick) ;;
  *) echo "Usage: sh scripts/simulator.sh up | down | udid" >&2; exit 2 ;;
esac

# One at a time, but the watcher's wait.
if [ -z "${SWITCH_SIM_LOCKED:-}" ]; then
  SWITCH_SIM_LOCKED=1 exec /usr/bin/lockf -k "$dir/lock" sh "$0" "$@"
fi

# The iOS runtimes here, newest first, as "<runtime id> <disk image id or -> <version>".
runtimes() {
  xcrun simctl runtime list -j 2> /dev/null > "$dir/.images" || echo '{}' > "$dir/.images"
  xcrun simctl list -j runtimes | /usr/bin/python3 -I -c '
import json, sys
images = {i["runtimeIdentifier"]: i["identifier"] for i in json.load(open(sys.argv[1])).values()
          if i.get("platformIdentifier") == "com.apple.platform.iphonesimulator"}
def version(v): return [int(n) for n in v.split(".") if n.isdigit()]
rs = [r for r in json.load(sys.stdin)["runtimes"] if r.get("platform") == "iOS" and r.get("isAvailable")]
for r in sorted(rs, key=lambda r: version(r["version"]), reverse=True):
    print(r["identifier"], images.get(r["identifier"], "-"), r["version"])
' "$dir/.images"
}

# Every simulator, as "<udid> <state> <runtime id> <name>".
devices() {
  xcrun simctl list -j devices | /usr/bin/python3 -I -c '
import json, sys
for runtime, ds in json.load(sys.stdin)["devices"].items():
    for d in ds:
        print(d["udid"], d["state"], runtime, d["name"])
'
}

# The shared device's udid, if it's here.
shared() { devices | awk -v n="$name" '{ u = $1; $1 = $2 = $3 = ""; sub(/^ +/, ""); if ($0 == n) { print u; exit } }'; }

booted() { devices | awk -v u="$1" '$1 == u && $2 == "Booted" { found = 1 } END { exit !found }'; }

# Shuts the shared device down, erasing it when its data has grown past erase_gb.
shut() {
  xcrun simctl shutdown "$1" > /dev/null 2>&1 || true
  kb=$(du -sk "$HOME/Library/Developer/CoreSimulator/Devices/$1/data" 2> /dev/null | awk '{ print $1 }')
  if [ "${kb:-0}" -gt $((erase_gb * 1048576)) ]; then
    xcrun simctl erase "$1" > /dev/null 2>&1 && say "erased the shared simulator ($((kb / 1048576)) GB of data)."
  fi
}

# Holders whose work has no process left are gone.
prune() {
  envs=$(ps -axwwE -o command= 2> /dev/null || true)
  for h in "$holders"/*; do
    [ -f "$h" ] || continue
    work=${h##*/}
    [ "$work" = by-hand ] && continue
    printf '%s\n' "$envs" | grep -qE "(^| )SWITCH_WORK=$work( |\$)" || rm -f "$h"
  done
}

held() { [ -n "$(ls "$holders")" ]; }

# Whether a tool on the Mac (xcodebuild, simctl, xctrace…) names the device: in use whoever runs it.
# What runs inside it names its data folder.
busy() { ps -axww -o command= | grep -F "$1" | grep -v -e /data/ -e 'grep -F' | grep -q .; }

holder=${SWITCH_WORK:-by-hand}

if [ "$1" = tick ]; then
  # The watcher's minute: shut it down once nothing holds it; 1 ends the watch.
  udid=$(shared)
  prune
  if [ -n "$udid" ] && booted "$udid" && { held || busy "$udid"; }; then exit 0; fi
  [ -z "$udid" ] || ! booted "$udid" || { shut "$udid"; say "shut down the shared simulator: nothing holds it."; }
  exit 1
fi

if [ "$1" = down ]; then
  rm -f "$holders/$holder"
  prune
  udid=$(shared)
  if [ -n "$udid" ] && ! held && booted "$udid" && ! busy "$udid"; then
    shut "$udid"
  fi
  exit 0
fi

# The runtime: the newest here, never downloaded while there is one.
list=$(runtimes)
if [ -z "$list" ]; then
  room $((min_gb + runtime_gb)) "downloading an iOS runtime (about $runtime_gb GB) and keeping $min_gb GB free" || exit 1
  say "no iOS runtime here: downloading the newest (about $runtime_gb GB)."
  xcodebuild -downloadPlatform iOS >&2 || { say "the download failed."; exit 1; }
  list=$(runtimes)
  [ -n "$list" ] || { say "still no iOS runtime after the download."; exit 1; }
fi
runtime=$(printf '%s\n' "$list" | head -n 1 | cut -d' ' -f1)

# Beyond one runtime and one device: each simulator but the shared one, and the shared one on an
# older runtime, while shut down; then the older runtimes nothing's booted on.
devices | while read -r u state rt rest; do
  [ "$state" = Shutdown ] || continue
  [ "$rest" = "$name" ] && [ "$rt" = "$runtime" ] && continue
  xcrun simctl delete "$u" > /dev/null 2>&1 && say "deleted the simulator $rest ($u)."
done
xcrun simctl delete unavailable > /dev/null 2>&1 || true
printf '%s\n' "$list" | tail -n +2 | while read -r rt image version; do
  [ "$image" != - ] || continue
  devices | awk -v r="$rt" '$3 == r && $2 != "Shutdown" { found = 1 } END { exit !found }' && continue
  xcrun simctl runtime delete "$image" > /dev/null 2>&1 && say "deleted the older iOS $version runtime."
done

udid=$(shared)
if [ -z "$udid" ] || { [ "$1" = up ] && ! booted "$udid"; }; then
  room "$min_gb" "a simulator" || exit 1
fi
if [ -z "$udid" ]; then
  # The newest plain Pro iPhone this iOS runs, else its newest iPhone.
  type=$(xcrun simctl list -j runtimes | /usr/bin/python3 -I -c '
import json, sys
r = next(r for r in json.load(sys.stdin)["runtimes"] if r["identifier"] == sys.argv[1])
phones = [t for t in r["supportedDeviceTypes"] if t.get("productFamily") == "iPhone"]
print(next((t for t in phones if "Pro" in t["name"] and "Max" not in t["name"]), phones[-1])["identifier"])
' "$runtime")
  udid=$(xcrun simctl create "$name" "$type" "$runtime")
  say "made the shared simulator ($udid)."
fi
if [ "$1" = udid ]; then
  echo "$udid"
  exit 0
fi
if ! booted "$udid"; then
  sh "$here/sim-gate.sh" 600 || exit 75
fi

: > "$holders/$holder"
if ! booted "$udid"; then
  xcrun simctl bootstatus "$udid" -b > /dev/null 2>&1 || { say "couldn't boot the shared simulator ($udid)."; exit 1; }
fi
# The watcher: shuts it down once every work holding it has ended. One at a time; not the work's own
# (no SWITCH_WORK), so it outlives the turn that started it, and from its own copy of this script,
# so it outlives the checkout too.
if ! kill -0 "$(cat "$dir/watcher" 2> /dev/null || echo none)" 2> /dev/null; then
  cp "$0" "$dir/simulator.sh"
  # From / so a worktree removed under it doesn't fill its log with getcwd errors every minute.
  (cd / && env -u SWITCH_WORK -u SWITCH_SIM_LOCKED nohup sh -c '
    echo $$ > "$1/watcher"
    while sleep 60; do /usr/bin/lockf -k "$1/lock" env SWITCH_SIM_LOCKED=1 sh "$1/simulator.sh" tick 2>> "$1/log" || break; done
    rm -f "$1/watcher"' sh "$dir" > /dev/null 2>&1 < /dev/null &)
fi
echo "$udid"
