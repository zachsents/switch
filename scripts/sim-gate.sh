#!/bin/sh
# Whether this Mac can take an iPhone simulator's boot (~300 processes and ~8 GB): memory not
# under pressure, at most 2 GB to reclaim (a lone boot beside 10 of 16 GB in use settled fine),
# never over 1.4 times physical memory in total, swap under 4 GB, both loads at most one per core,
# indexing under half a core, and no other heavy job running (a Rust release build, another xcodebuild,
# Blender). A boot on top of a macOS update's reindex held a Mac mini at load 250-410 for half an
# hour, twice in an evening; one beside a Rust release build, at load 470 with swap growing 16 GB/h.
#
#   sh scripts/sim-gate.sh [seconds]   waits up to that long (default 0) for the Mac to ease:
#                                      0 once it has, else 75 with what held it on stderr.
#                                      A refused job's retry: this with 86400, set as a script whose
#                                      end wakes it, never a hold someone has to lift.
#
# After the shared simulator's boots trip its watcher (scripts/simulator.sh writes
# <dir>/simulator/trips: "<boots in a row> <when> <memory|load>"), no boot for an hour, doubling
# with each trip in a row up to a day, and after a memory trip only with no memory to reclaim at all
# (in use plus the boot's within physical memory): on Dec 15 a caller retrying `up` in a loop booted
# a Mac mini 8 times in 6 hours, each boot admitted at 10 of 16 GB in use, each tripped on swap
# 70 s in, each a storm (load 65-116, the simulator's daemons killed mid-boot). A boot that settles
# clears it. Those trips are the simulator's own: a desktop build's check (scripts/desktop-ready.sh,
# SWITCH_GATE_BUILD=1) skips them, since a memory trip a week old held every desktop release on a
# Mac mini for two days (Dec 18-20, at 12-13 of 16 GB in use with swap under 3 GB).
#
# scripts/simulator.sh waits on it before booting; on a Mac, the core puts it under every agent
# turn's `xcrun` and `xcodebuild` (packages/core/src/sim-gate.ts), so no other way boots one.
set -u
wait_s=${1:-0}
cores=$(sysctl -n hw.logicalcpu 2> /dev/null || echo 8)
sim_mb=$((${SWITCH_SIM_GB:-8} * 1024))
swap_max_mb=$((${SWITCH_SIM_SWAP_GB:-4} * 1024))
total_mb=$(($(sysctl -n hw.memsize 2> /dev/null || echo 0) / 1048576))
# A single dip in indexing (85% CPU) admitted a boot that added 1100 MB of swap.
# The shared boot waits for a full quiet minute. The stand-ins recheck the current sample.
quiet=0
previous=
waited=0
while :; do
  level=$(sysctl -n kern.memorystatus_vm_pressure_level 2> /dev/null || echo 4)
  loads=$(sysctl -n vm.loadavg 2> /dev/null | tr -d '{}')
  indexing=$(ps -axo %cpu=,comm= 2> /dev/null | awk '
    $0 ~ /\/(mds|mds_stores|mdworker|mdworker_shared|mediaanalysisd|photoanalysisd|corespotlightd|textunderstandingd|photolibraryd|coresymbolicationd|modelcatalogd|TGOnDeviceInferenceProviderService)$/ { s += $1 }
    END { printf "%d", NR ? s : 100 }')
  # In use, as Activity Monitor counts it: apps' memory, wired and compressed, in MB.
  memory=$(vm_stat 2> /dev/null | awk '
    /page size of/ { p = $8 } /^Anonymous pages/ { a = $3 } /^Pages purgeable/ { g = $3 }
    /^Pages wired down/ { w = $4 } /^Pages occupied by compressor/ { c = $5 }
    /^Swapouts:/ { out = $2 }
    END { if (p && a && w && out != "") printf "%d %d", (a - g + w + c) * p / 1048576, out }')
  used_mb=${memory% *}
  swapouts=${memory#* }
  # Swap in use, in MB ("total = 3072.00M  used = 1887.19M  free = ...").
  swap_mb=$(sysctl -n vm.swapusage 2> /dev/null | awk '
    { for (i = 1; i < NF; i++) if ($i == "used") { v = $(i + 2); m = (v ~ /G$/) ? 1024 : 1; sub(/[MG]$/, "", v); printf "%d", v * m } }')
  # Heavy jobs by what runs (a process's own executable, never a shell or stand-in naming one).
  heavy=$(ps -axww -o pid=,args= 2> /dev/null | awk '
    END { if (!NR) print "process list unavailable" }
    { n = $2; sub(/.*\//, "", n); rest = " " $0 " " }
    n == "xcodebuild" || n == "Blender" || n == "blender" ||
      (n == "rustc" && rest ~ /opt-level=[123sz] /) ||
      (n == "cargo" && (rest ~ / (--release|-r|--profile[= ]release|install) /)) { printf "%s%s (%s)", sep, n, $1; sep = ", " }')
  # The shared simulator's trips in a row (see above): how long it still waits, and whether the
  # last one was memory's.
  backoff=
  reclaim_mb=2048
  if [ -z "${SWITCH_GATE_BUILD:-}" ] &&
    read -r trips tripped_at trip_kind < "${SWITCH_DIR:-$HOME/.switch}/simulator/trips" 2> /dev/null &&
    [ "${trips:-0}" -gt 0 ] 2> /dev/null && [ "${tripped_at:-0}" -gt 0 ] 2> /dev/null; then
    hold=3600
    n=1
    while [ "$n" -lt "$trips" ] && [ "$hold" -lt 86400 ]; do
      hold=$((hold * 2))
      n=$((n + 1))
    done
    [ "$hold" -le 86400 ] || hold=86400
    left=$((tripped_at + hold - $(date +%s)))
    [ "$left" -le 0 ] || backoff="the shared simulator's last $trips boot(s) in a row tripped its watcher, so none for another $(((left + 59) / 60)) min"
    [ "$trip_kind" != memory ] || reclaim_mb=0
  fi
  held="load $loads on $cores cores, pressure $level, used ${used_mb} MB of $total_mb MB plus $sim_mb MB, swap at $((${swap_mb:-0} / 1024)) GB ($swap_mb MB), swapouts $swapouts, indexing ${indexing}% CPU${heavy:+, heavy: $heavy}${backoff:+, $backoff}"
  [ "$reclaim_mb" -gt 0 ] || held="$held, none to reclaim after a memory trip"
  if [ -z "$backoff" ] && [ "$level" = 1 ] && [ "$indexing" -lt 50 ] && [ -z "$heavy" ] &&
    [ -n "$used_mb" ] && [ $((used_mb + sim_mb)) -le $((total_mb + reclaim_mb)) ] &&
    [ $(((used_mb + sim_mb) * 10)) -le $((total_mb * 14)) ] &&
    [ -n "$swap_mb" ] && [ "$swap_mb" -lt "$swap_max_mb" ] &&
    printf '%s\n' "$loads" | awk -v c="$cores" 'NF >= 2 && $1 <= c && $2 <= c { ok=1 } END { exit !ok }'; then
    if [ "$previous" = "$swapouts" ]; then quiet=$((quiet + 15)); else quiet=0; fi
    previous=$swapouts
    if [ "$wait_s" -eq 0 ] || [ "$quiet" -ge 60 ]; then
      if [ "$wait_s" -gt 0 ]; then echo "simulator: quiet for ${quiet}s ($held)." >&2; fi
      exit 0
    fi
    held="$held, quiet for ${quiet}s of 60s"
  else
    previous=
    quiet=0
  fi
  if [ "$waited" -ge "$wait_s" ]; then
    echo "simulator: this Mac is too busy to boot a simulator ($held). Don't retry in a loop: set a script running \`sh scripts/sim-gate.sh 86400\` and watch its end (it ends once the Mac eases), then boot it with scripts/simulator.sh up. No one releases this by hand." >&2
    exit 75
  fi
  [ "$waited" -gt 0 ] || echo "simulator: waiting for the Mac to ease before booting ($held), $((wait_s / 60)) min at most." >&2
  sleep 15
  waited=$((waited + 15))
done
