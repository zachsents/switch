#!/bin/sh
# Whether this Mac can take an iPhone simulator's boot (~300 processes and ~8 GB): memory not
# under pressure, what's in use plus the simulator at most 1.4 times the Mac's memory (macOS
# compresses and reclaims the rest: a lone boot beside 10 of 16 GB in use settled fine) and swap
# under 4 GB (a calm 16 GB Mac mini held 1.7-3.3 GB over a day; its stalls ran 4-9 GB), the 1- and
# 5-minute load at most
# 1.5 per core, no macOS indexing running hot (Spotlight, photo and media analysis over one core
# between them), and no other heavy job running (a Rust release build, another xcodebuild,
# Blender). A boot on top of a macOS update's reindex held a Mac mini at load 250-410 for half an
# hour, twice in an evening; one beside a Rust release build, at load 470 with swap growing 16 GB/h.
#
#   sh scripts/sim-gate.sh [seconds]   waits up to that long (default 0) for the Mac to ease:
#                                      0 once it has, else 75 with what held it on stderr.
#
# scripts/simulator.sh waits on it before booting; on a Mac, the core puts it under every agent
# turn's `xcrun` and `xcodebuild` (packages/core/src/sim-gate.ts), so no other way boots one.
set -u
wait_s=${1:-0}
cores=$(sysctl -n hw.logicalcpu 2> /dev/null || echo 8)
sim_mb=$((${SWITCH_SIM_GB:-8} * 1024))
swap_max_mb=$((${SWITCH_SIM_SWAP_GB:-4} * 1024))
total_mb=$(($(sysctl -n hw.memsize 2> /dev/null || echo 0) / 1048576))
waited=0
while :; do
  level=$(sysctl -n kern.memorystatus_vm_pressure_level 2> /dev/null || echo 1)
  loads=$(sysctl -n vm.loadavg 2> /dev/null | tr -d '{}')
  indexing=$(ps -axo %cpu=,comm= 2> /dev/null | awk '
    $2 ~ /\/(mds|mds_stores|mdworker|mdworker_shared|mediaanalysisd|photoanalysisd|corespotlightd)$/ { s += $1 }
    END { printf "%d", s }')
  # In use, as Activity Monitor counts it: apps' memory, wired and compressed, in MB.
  used_mb=$(vm_stat 2> /dev/null | awk '
    /page size of/ { p = $8 } /^Anonymous pages/ { a = $3 } /^Pages purgeable/ { g = $3 }
    /^Pages wired down/ { w = $4 } /^Pages occupied by compressor/ { c = $5 }
    END { printf "%d", (a - g + w + c) * p / 1048576 }')
  # Swap in use, in MB ("total = 3072.00M  used = 1887.19M  free = ...").
  swap_mb=$(sysctl -n vm.swapusage 2> /dev/null | awk '
    { for (i = 1; i < NF; i++) if ($i == "used") { v = $(i + 2); m = (v ~ /G$/) ? 1024 : 1; sub(/[MG]$/, "", v); printf "%d", v * m } }')
  # Heavy jobs by what runs (a process's own executable, never a shell or stand-in naming one).
  heavy=$(ps -axww -o pid=,args= 2> /dev/null | awk '
    { n = $2; sub(/.*\//, "", n); rest = " " $0 " " }
    n == "xcodebuild" || n == "Blender" || n == "blender" ||
      (n == "rustc" && rest ~ /opt-level=[123sz] /) ||
      (n == "cargo" && (rest ~ / (--release|-r|--profile[= ]release|install) /)) { printf "%s%s (%s)", sep, n, $1; sep = ", " }')
  if [ "${level:-1}" -lt 2 ] && [ "${indexing:-0}" -lt 100 ] && [ -z "$heavy" ] &&
    { [ "$total_mb" -eq 0 ] || [ -z "$used_mb" ] || [ $(((used_mb + sim_mb) * 10)) -le $((total_mb * 14)) ]; } &&
    [ "${swap_mb:-0}" -lt "$swap_max_mb" ] &&
    printf '%s\n' "$loads" | awk -v c="$cores" '{ exit !($1 <= 1.5 * c && $2 <= 1.5 * c) }'; then
    exit 0
  fi
  held="load $(printf '%s\n' "$loads" | awk '{ print $1 ", " $2 }') on $cores cores, memory pressure level $level, $((${used_mb:-0} / 1024)) of $((total_mb / 1024)) GB in use with $((sim_mb / 1024)) GB to add, swap at $((${swap_mb:-0} / 1024)) GB, indexing at ${indexing}% CPU${heavy:+, heavy: $heavy}"
  if [ "$waited" -ge "$wait_s" ]; then
    echo "simulator: this Mac is too busy to boot a simulator ($held). Don't retry now: come back in a later turn (a watch), and boot it only with scripts/simulator.sh up." >&2
    exit 75
  fi
  [ "$waited" -gt 0 ] || echo "simulator: waiting for the Mac to ease before booting ($held), $((wait_s / 60)) min at most." >&2
  sleep 15
  waited=$((waited + 15))
done
