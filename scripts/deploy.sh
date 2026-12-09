#!/bin/sh
# Deploys main from GitHub, the one repository, on the core's machine: scripts/ship.sh's loop (checks,
# compile, sign, canary, swap, watch) for main as it is when its turn comes. The repository is
# deploy.json's `repo` (its https URL); ~/.switch/src is the deploy's own clone of it, never worked in.
#   deploy.sh poll    main on GitHub, read every 20 s by the deploy-watch unit (ship.sh installs it, to
#                     run the live release's copy of this): when it moved since the last read and isn't
#                     live, its deploy, in a session of its own
#   deploy.sh <sha>   the landing recorded as it reaches the core's machine (the pressure that pauses
#                     running turns, ship.sh), then, one ship at a time, whichever deploy has the turn
#                     ships main as it is then (every landing since the last ship, at once), unless
#                     it's live already or just failed (~/.switch/failed; `ship.sh <sha>` by hand
#                     retries it)
set -eu
S=${SWITCH_SHIP_DIR:-$HOME/.switch}
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
. "$(dirname "$SELF")/os.sh"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$LOGS"
url=$(conf repo)
[ -n "$url" ] || { echo "[deploy] FAILED: ~/.switch/deploy.json needs repo, the repository's https URL" >&2; exit 1; }
live() { basename "$(readlink "$S/current" 2>/dev/null || echo none)"; }

if [ "${1:-}" = poll ]; then
  m=$(git ls-remote "$url" refs/heads/main 2>/dev/null | cut -f1) || exit 0
  [ -n "$m" ] && [ "$m" != "$(live)" ] && [ "$m" != "$(cat "$S/failed" 2>/dev/null)" ] || exit 0
  if [ "$m" = "$(cat "$S/deploy-seen" 2>/dev/null)" ]; then
    # Seen, yet not live: a deploy is on its way, unless none has held ship.lock for 2 min (one a
    # restart cut off), when it starts again.
    [ -n "$(find "$S/deploy-seen" -mmin +2)" ] && lk 0 "$S/ship.lock" true 2>/dev/null || exit 0
    echo "[poll $(date '+%F %T')] $m isn't live and no deploy has it: deploying it again" >>"$LOGS/deploy.log"
  else
    echo "[poll $(date '+%F %T')] main is $m" >>"$LOGS/deploy.log"
  fi
  echo "$m" >"$S/deploy-seen"
  # In a session of its own: the deploy outlives this poll, its unit, and the core the ship stops.
  if [ "$OS" = Darwin ]; then
    nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh "$SELF" "$m" >>"$LOGS/deploy.log" 2>&1 </dev/null &
  else
    systemd-run --user --quiet --collect -p StandardOutput=append:"$LOGS/deploy.log" -p StandardError=append:"$LOGS/deploy.log" \
      --setenv=PATH="$PATH" sh "$SELF" "$m"
  fi
  exit 0
fi

sha=${1:?usage: deploy.sh poll | <sha>}
t0=$(date +%s)
lk 600 "$S/landings.lock" sh -c "grep -qs ' $sha\$' '$S/landings' || echo \"\$(date +%s) $sha\" >> '$S/landings'"
export S url
lk 21600 "$S/ship.lock" sh -c '
  set -e
  [ -d "$S/src/.git" ] || git clone -q "$url" "$S/src"
  cd "$S/src"
  git remote set-url origin "$url"
  git fetch -q origin
  m=$(git rev-parse origin/main)
  [ "$m" = '"$sha"' ] || echo "'"$sha"' superseded by $m, which ships in its place"
  [ "$m" != "$(basename "$(readlink "$S/current")")" ] || { echo "$m is live already"; exit 0; }
  [ "$m" != "$(cat "$S/failed" 2>/dev/null)" ] || { echo "$m failed already; the next landing ships"; exit 0; }
  git checkout -q --detach --force "$m"
  git clean -qfd
  exec sh scripts/ship.sh "$m"
' 2>&1 | tee -a "$LOGS/ship.log"
if [ "$(live)" = "$sha" ]; then
  echo "[deploy] $sha live, $(($(date +%s) - t0)) s after it landed"
elif [ "$(git -C "$S/src" rev-parse origin/main 2>/dev/null)" != "$sha" ]; then
  echo "[deploy] $sha superseded: a newer landing ships in its place"
else
  echo "[deploy] $sha not live (live: $(live))"
  exit 1
fi
