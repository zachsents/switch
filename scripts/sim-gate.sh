#!/bin/sh
# Whether this Mac can take an iPhone simulator's boot (~300 processes and a few GB): memory not
# under pressure, the 1- and 5-minute load at most 1.5 per core, and no macOS indexing running hot
# (Spotlight, photo and media analysis over one core between them). A boot on top of a macOS
# update's reindex held a Mac mini at load 250-410 for half an hour, twice in an evening.
#
#   sh scripts/sim-gate.sh [seconds]   waits up to that long (default 0) for the Mac to ease:
#                                      0 once it has, else 75 with what held it on stderr.
#
# scripts/simulator.sh waits on it before booting; on a Mac, the core puts it under every agent
# turn's `xcrun` and `xcodebuild` (packages/core/src/sim-gate.ts), so no other way boots one.
set -u
wait_s=${1:-0}
cores=$(sysctl -n hw.logicalcpu 2> /dev/null || echo 8)
waited=0
while :; do
  level=$(sysctl -n kern.memorystatus_vm_pressure_level 2> /dev/null || echo 1)
  loads=$(sysctl -n vm.loadavg 2> /dev/null | tr -d '{}')
  indexing=$(ps -axo %cpu=,comm= 2> /dev/null | awk '
    $2 ~ /\/(mds|mds_stores|mdworker|mdworker_shared|mediaanalysisd|photoanalysisd|corespotlightd)$/ { s += $1 }
    END { printf "%d", s }')
  if [ "${level:-1}" -lt 2 ] && [ "${indexing:-0}" -lt 100 ] &&
    printf '%s\n' "$loads" | awk -v c="$cores" '{ exit !($1 <= 1.5 * c && $2 <= 1.5 * c) }'; then
    exit 0
  fi
  held="load $(printf '%s\n' "$loads" | awk '{ print $1 ", " $2 }') on $cores cores, memory pressure level $level, indexing at ${indexing}% CPU"
  if [ "$waited" -ge "$wait_s" ]; then
    echo "simulator: this Mac is too busy to boot a simulator ($held). Don't retry now: come back in a later turn (a watch), and boot it only with scripts/simulator.sh up." >&2
    exit 75
  fi
  [ "$waited" -gt 0 ] || echo "simulator: waiting for the Mac to ease before booting ($held), $((wait_s / 60)) min at most." >&2
  sleep 15
  waited=$((waited + 15))
done
