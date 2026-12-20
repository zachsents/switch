#!/bin/sh
# Waits for the build Mac to be ready. Run it BEFORE taking the shared heavy.lock (a build never sits
# on the lock while it waits for disk or load: every other heavy job would queue behind it). With
# READY_ONCE=1 it checks once, under the lock, and exits 75 when not ready so the caller releases
# the lock and waits again. Only diagnostics go to stderr.
set -eu
here=$(dirname "$0")
while :; do
  if ! df -k "$HOME" | awk 'NR == 2 && $4 > 19*1024*1024 { ok=1 } END { exit !ok }'; then
    echo "desktop: waiting for over 19 GiB free" >&2
  elif pgrep -x launchd_sim >/dev/null; then
    echo "desktop: waiting for the simulator to shut down" >&2
  elif SWITCH_GATE_BUILD=1 SWITCH_SIM_GB=4 sh "$here/sim-gate.sh" 0; then
    echo "desktop: build Mac ready" >&2
    exit 0
  else
    echo "desktop: waiting for load and memory to ease" >&2
  fi
  [ -z "${READY_ONCE:-}" ] || exit 75
  sleep 30
done
