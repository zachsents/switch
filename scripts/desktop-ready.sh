#!/bin/sh
# Under the build Mac's shared heavy.lock. Wait here, not in the core deploy or
# behind a marker that can outlive the pressure. Only diagnostics go to stderr.
set -eu
here=$(dirname "$0")
while :; do
  if ! df -k "$HOME" | awk 'NR == 2 && $4 > 19*1024*1024 { ok=1 } END { exit !ok }'; then
    echo "desktop: waiting for over 19 GiB free" >&2
  elif pgrep -x launchd_sim >/dev/null; then
    echo "desktop: waiting for the simulator to shut down" >&2
  elif SWITCH_SIM_GB=4 sh "$here/sim-gate.sh" 0; then
    echo "desktop: build Mac ready" >&2
    exit 0
  else
    echo "desktop: waiting for load and memory to ease" >&2
  fi
  sleep 30
done
