#!/bin/bash
# docker, for a gated run: a container lives outside the run's own memory limit (docker's daemon starts it), so one made
# without a limit gets the run's. gate.py counts what a limited container may still take as spoken for.
real=/usr/bin/docker
if [ -n "$BOXGATE_MB" ] && { [ "$1" = run ] || [ "$1" = create ]; }; then
  for a in "$@"; do
    case "$a" in -m | -m=* | --memory | --memory=*) exec $real "$@" ;; esac
  done
  verb=$1
  shift
  echo "$BOXGATE_MB" >> "/run/boxgate/runs/$BOXGATE_ID.docker"
  exec $real "$verb" --memory "${BOXGATE_MB}m" "$@"
fi
exec $real "$@"
