#!/bin/sh
# The gate on main: a commit reaches main only once it passes the checks a deploy runs (bun run
# check: denylist, UI copy, catalogs, every package's tests, lint, format). scripts/hook.sh runs
# main's copy of this as main is about to move (reference-transaction's prepared phase), on a
# workstation's repo.git and on the core machine's (a push), and a failure refuses the update: a
# broken commit never lands, so it never fails every deploy after it. Checked in ~/.switch/land-check,
# a clone sharing the repository's objects whose node_modules stay between checks, one at a time.
# A commit that passed here is remembered (~/.switch/land-checked) and not checked again.
# main's lock is held meanwhile: repo.git's core.filesRefLockTimeout (ship.sh sets it) has another
# landing wait for it, not fail.
#   land-check.sh <repo> <sha>
# SWITCH_LAND_UNCHECKED=<why> lets one through unchecked (a commit the core's gate passed already).
set -u
repo=$1 sha=$2
S=$HOME/.switch
if [ -n "${SWITCH_LAND_UNCHECKED:-}" ]; then
  echo "[land] $sha unchecked: $SWITCH_LAND_UNCHECKED" >&2
  exit 0
fi
grep -qsx "$sha" "$S/land-checked" && exit 0
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
# A push's objects may still be in its quarantine.
q=${GIT_QUARANTINE_PATH:-}
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY
[ -z "$q" ] || export GIT_ALTERNATE_OBJECT_DIRECTORIES=$q
mkdir -p "$S"
if [ "$(uname -s)" = Darwin ]; then
  lock() { lockf -k "$S/land-check.lock" "$@"; }
else
  lock() { flock -o "$S/land-check.lock" "$@"; }
fi
if [ -z "${SWITCH_LAND_LOCKED:-}" ]; then
  export SWITCH_LAND_LOCKED=1
  lock sh "$0" "$@"
  exit $?
fi
dir=$S/land-check
log=$S/land-check.log
echo "[land] checking $sha before it lands on main (bun run check)" >&2
t0=$(date +%s)
{
  [ -d "$dir/.git" ] || { rm -rf "$dir" && git clone -q --shared --no-checkout "$repo" "$dir"; } &&
    cd "$dir" && git checkout -q --force --detach "$sha" && git clean -qfd &&
    bun install --frozen-lockfile --filter '!./extensions/*' &&
    BUN_BE_BUN=1 bun run check   # a `bun` found in Bun's shared node shim may be a core's binary (ship.sh)
} >"$log" 2>&1
rc=$?
if [ "$rc" != 0 ]; then
  tail -40 "$log" >&2
  echo "[land] REFUSED: $sha fails the checks a deploy runs (the log above, all of it in $log); fix it and land again" >&2
  exit 1
fi
echo "$sha" >>"$S/land-checked"
tail -200 "$S/land-checked" >"$S/land-checked.new" && mv "$S/land-checked.new" "$S/land-checked"
echo "[land] $sha passed the checks in $(($(date +%s) - t0)) s" >&2
