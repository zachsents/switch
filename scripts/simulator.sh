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
# 10 min at most, then exiting 75: retry once `sh scripts/sim-gate.sh 86400`, set as a script,
# ends (the Mac eased), never in a loop and never on someone's clearance. With no iOS runtime here it downloads the newest only with 8 GB to spare after it. Up, it deletes what goes beyond one runtime
# and one device: older iOS runtimes and other simulators, each only while shut down.
#
# Booted, it's watched every 10 s (the watcher's `tick`) and shut down at once when it loads the
# Mac past what it can take. A boot's grace lasts until its own load has passed: at least a minute,
# and until the 1- and 5-minute loads are both under 2 per core, 6 min at most (a boot on a 10-core Mac mini peaked at load5 34 and
# was back under 20 about 4 min in, falling 0.75 every 10 s with memory and swap calm); `up` returns
# only once it has, so no work runs in it. In it, the 5-minute load over 3.5 per core stops it;
# past the 6 min, so does a load still over 2 per core. At any time, critical memory pressure or
# swap grown 512 MB since the boot stops it; after the grace, so do the 5-minute load over 2 per
# core and memory pressure past normal (a boot alone reached "warn" with 76% free). After a trip it
# keeps watching for an hour, or until `up` boots it again past the gate: a boot any other way (a
# script's xcodebuild against it, simctl) is shut down at once, and the sim-gate stand-ins
# (packages/core/src/sim-gate.ts) refuse one while <dir>/tripped is there. A boot outside `up` with
# no trip is watched as one of its own. What tripped it is in <dir>/tripped and its log. Trips in a
# row are counted in <dir>/trips (cleared by a boot that settles): the gate then holds the next boot
# an hour, doubling to a day, so a caller retrying `up` gets 75 instead of booting into a storm.
#
#   sh scripts/simulator.sh verdict <s since boot> <settled 0|1> <load1> <load5> <pressure level> <swap MB>
#                                   <swap MB at boot> <cores>   prints "trip <why>", "settled" (its
#                                   grace ends now), or nothing.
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
  verdict)
    # Pure: the watcher's rule, apart from the Mac, so it can be tested.
    awk -v t="$2" -v g="$3" -v l1="$4" -v l="$5" -v p="$6" -v w="$7" -v w0="$8" -v c="$9" 'BEGIN {
      if (p >= 4) { printf "trip memory pressure level %d (critical)", p; exit }
      if (w - w0 > 512) { printf "trip swap grew %d MB since the boot", w - w0; exit }
      if (g == 0) {
        # Passed, not yet begun: load5 lags a boot by a minute or more, so it was still under 2 per
        # core as a warm boot finished (and rose to 26 after); the 1-minute load shows the burst.
        if (t >= 60 && l1 <= 2 * c && l <= 2 * c) { printf "settled"; exit }
        if (t >= 360) { printf "trip the boot did not settle in 6 min (5-minute load %s, over %s)", l, 2 * c; exit }
        if (l > 3.5 * c) { printf "trip 5-minute load %s over %s in the boot", l, 3.5 * c }
        exit
      }
      if (p >= 2) { printf "trip memory pressure level %d", p; exit }
      if (l > 2 * c) { printf "trip 5-minute load %s over %s", l, 2 * c }
    }'
    exit 0
    ;;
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
# (Reading to the end: an awk that exits early broke the list's pipe, a line in the log each time.)
shared() { devices | awk -v n="$name" '{ u = $1; $1 = $2 = $3 = ""; sub(/^ +/, ""); if ($0 == n && !f) { print u; f = 1 } }'; }

booted() { devices | awk -v u="$1" '$1 == u && $2 == "Booted" { found = 1 } END { exit !found }'; }

# Shuts the shared device down, erasing it when what tasks put in it has grown past erase_gb. The
# system's own first-boot downloads (MobileAsset, about 1.4 GB, and the wallpaper posters, about
# 0.7 GB) don't count: counted, a fresh device passed 3 GB on its first boot, so every boot was a
# first boot again (those downloads, indexing and log storms inside: load 90 to 390 on a Mac mini).
shut() {
  xcrun simctl shutdown "$1" > /dev/null 2>&1 || true
  rm -f "$dir/boot"
  data="$HOME/Library/Developer/CoreSimulator/Devices/$1/data"
  all=$(du -sk "$data" 2> /dev/null | awk '{ print $1 }')
  system=$(du -sk "$data/private/var/MobileAsset" "$data/Library/Application Support/PRBPosterExtensionDataStore" 2> /dev/null | awk '{ s += $1 } END { print s + 0 }')
  kb=$((${all:-0} - system))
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

# Swap in use, in MB.
swap() { sysctl -n vm.swapusage 2> /dev/null | awk '{ for (i = 1; i < NF; i++) if ($i == "used") { v = $(i + 2); m = (v ~ /G$/) ? 1024 : 1; sub(/[MG]$/, "", v); printf "%d", v * m } }'; }

# The rule on the booted device "$1": marks its grace over, or shuts it down and records why (1).
judge() {
  read -r since swap0 settled < "$dir/boot" || true
  v=$(sh "$here/simulator.sh" verdict $(($(date +%s) - ${since:-0})) "$([ -n "${settled:-}" ] && echo 1 || echo 0)" \
    "$(sysctl -n vm.loadavg | awk '{ print $2 }')" "$(sysctl -n vm.loadavg | awk '{ print $3 }')" \
    "$(sysctl -n kern.memorystatus_vm_pressure_level 2> /dev/null || echo 1)" \
    "$(swap)" "${swap0:-0}" "$(sysctl -n hw.logicalcpu 2> /dev/null || echo 8)")
  case $v in
    settled)
      echo "${since:-0} ${swap0:-0} $(date +%s)" > "$dir/boot"
      rm -f "$dir/trips"
      ;;
    trip\ *)
      why=${v#trip }
      rm -f "$holders"/*
      xcrun simctl shutdown "$1" > /dev/null 2>&1 || true
      rm -f "$dir/boot"
      printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$why" > "$dir/tripped"
      # Trips in a row, for the gate's backoff (scripts/sim-gate.sh): a caller retrying `up` in a
      # loop booted a Mac mini into 8 storms on Dec 15, each tripped on swap in its grace.
      read -r trips _ < "$dir/trips" 2> /dev/null || trips=0
      case $trips in "" | *[!0-9]*) trips=0 ;; esac
      case $why in swap* | memory*) kind=memory ;; *) kind=load ;; esac
      echo "$((${trips:-0} + 1)) $(date +%s) $kind" > "$dir/trips"
      # What ran hottest then, beside it: on Dec 13 a boot went from load 4 to 153 in 30 s, and the
      # trip left nothing saying which of the simulator's processes (or the Mac's) did it.
      ps -Ao pcpu=,rss=,comm= -r 2> /dev/null | head -30 > "$dir/tripped.ps" || true
      say "shut down the shared simulator: $why."
      return 1
      ;;
  esac
  return 0
}

if [ "$1" = tick ]; then
  # The watcher's 10 s: shut it down when it loads the Mac past what it takes, when it was booted
  # past the gate after a trip, or once nothing holds it; 1 ends the watch.
  udid=$(shared)
  tripped=
  if [ -f "$dir/tripped" ]; then
    if [ -n "$(find "$dir/tripped" -mmin -60 2> /dev/null)" ]; then
      tripped=1
    else
      rm -f "$dir/tripped"
    fi
  fi
  if [ -n "$udid" ] && [ ! -f "$dir/boot" ] && booted "$udid"; then
    if [ -n "$tripped" ]; then
      rm -f "$holders"/*
      xcrun simctl shutdown "$udid" > /dev/null 2>&1 || true
      say "shut down the shared simulator: booted outside simulator.sh up after a trip ($(cut -d' ' -f3- "$dir/tripped"))."
      exit 0
    fi
    echo "$(date +%s) $(swap)" > "$dir/boot"
  fi
  if [ -n "$udid" ] && [ -f "$dir/boot" ] && booted "$udid"; then
    judge "$udid" || exit 0
  fi
  prune
  if [ -n "$udid" ] && booted "$udid" && { held || busy "$udid"; }; then exit 0; fi
  [ -z "$udid" ] || ! booted "$udid" || { shut "$udid"; say "shut down the shared simulator: nothing holds it."; }
  # After a trip it keeps watching, for a boot past the gate.
  [ -z "$tripped" ] || exit 0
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
  rm -f "$dir/tripped"
  echo "$(date +%s) $(swap)" > "$dir/boot"
  xcrun simctl bootstatus "$udid" -b > /dev/null 2>&1 || { say "couldn't boot the shared simulator ($udid)."; exit 1; }
fi
# The watcher: shuts it down once every work holding it has ended. One at a time; not the work's own
# (no SWITCH_WORK), so it outlives the turn that started it, and from its own copy of this script,
# so it outlives the checkout too.
if ! kill -0 "$(cat "$dir/watcher" 2> /dev/null || echo none)" 2> /dev/null; then
  cp "$0" "$dir/simulator.sh"
  # From / so a worktree removed under it doesn't fill its log with getcwd errors every minute. The
  # whole group off the caller's output: on Dec 13 the subshell that started it kept `up`'s stdout
  # pipe open after a trip, so a caller's `$(simulator.sh up)` never returned and held heavy.lock.
  (cd / && env -u SWITCH_WORK -u SWITCH_SIM_LOCKED nohup sh -c '
    echo $$ > "$1/watcher"
    while sleep 10; do /usr/bin/lockf -k "$1/lock" env SWITCH_SIM_LOCKED=1 sh "$1/simulator.sh" tick 2>> "$1/log" || break; done
    rm -f "$1/watcher"' sh "$dir" > /dev/null 2>&1 < /dev/null &) > /dev/null 2>&1 < /dev/null
fi
# No work in a boot's grace: back only once its own load has passed (6 min at most), else 75.
[ -f "$dir/boot" ] || echo "$(date +%s) $(swap) $(date +%s)" > "$dir/boot"
while read -r _ _ settled < "$dir/boot" && [ -z "${settled:-}" ]; do
  judge "$udid" || { say "set a script running \`sh scripts/sim-gate.sh 86400\` and retry when it ends; don't retry now."; exit 75; }
  read -r _ _ settled < "$dir/boot" || true
  [ -n "${settled:-}" ] && break
  sleep 10
done
echo "$udid"
