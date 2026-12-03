#!/bin/sh
# Fails, saying so, with under <GB> free on this Mac's disk (8 unless given; SWITCH_MIN_FREE_GB), so a
# build, a simulator or a download never starts on a disk it would fill:
#   sh scripts/room.sh [GB] [what needs it]
set -eu
need=${1:-${SWITCH_MIN_FREE_GB:-8}}
free=$(df -k "$HOME" | awk 'NR == 2 { print int($4 / 1048576) }')
if [ "$free" -lt "$need" ]; then
  echo "Only $free GB free on this Mac's disk, under the $need GB ${2:-this} needs: make room first, then run it again." >&2
  exit 1
fi
