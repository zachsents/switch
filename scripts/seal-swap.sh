#!/bin/sh
# Linux forward swap only. ship.lock, backup.lock and brain.lock held by the deploy,
# taken in that order. The old pair is frozen, the single writer is inactive.
set -eu
umask 077
S=$1
pair=$2
request=$S/seal-connections
[ ! -L "$request" ]
[ "$(stat -c %u:%a "$request")" = "$(id -u):600" ]
{
  read -r minimum
  read -r service
  IFS= read -r snapshot
} <"$request"
[ -n "$service" ] && [ "$service" = "${SWITCH_KEYCHAIN:-switch-connections}" ] || exit 1
export SWITCH_KEYCHAIN="$service"
printf '%s\n' "$minimum" | grep -Eq '^[0-9a-f]{40}$'
previous=$(basename "$(readlink "$S/current")")
git -C "$S/src" merge-base --is-ancestor "$minimum" "$previous"
[ "$(git -C "$S/src" rev-parse HEAD)" = "$3" ]
# The stopped checkpoint must still match the verified snapshot. upgrade
# independently compares each original with the corresponding backup bytes.
fingerprint=$(awk '{print $2}' "$pair/state")
[ -n "$fingerprint" ]
awk -v expected="$fingerprint" '$1=="connections" {n++; ok=NF==3 && $2==expected} END {exit !(n==1 && ok)}' "$snapshot/manifest"
pass=$HOME/.config/switch/backup.pass
tool=$S/src/scripts/connection-store.ts
bun "$tool" upgrade "$S" "$pass" "$snapshot"
bun "$tool" verify "$S" "$pass" "$snapshot"
mv "$request" "$S/releases/$3/seal-complete"
