#!/bin/sh
# `bun run deploy [ref]`, from a workstation: pushes <ref> (main) to the machine the core runs on,
# which runs the loop (scripts/ship.sh: checks, compile, sign, canary, swap, watch). One deploy at a
# time there; a deploy that a newer push overtook while it waited is skipped, so landings coalesce.
# scripts/hook.sh runs this when main moves, on a workstation or in the core machine's own repo.git.
# Wherever it ran, every machine's host takes the release the core runs as it links to it
# (packages/core/src/release.ts). The core machine's ssh name: $SWITCH_SERVER, else `core` in
# ~/.switch/deploy.json, else `server` (a core on the server Mac); on that machine itself, none.
set -eu
key() {
  python3 -c 'import json, os, sys
try:
    print(json.load(open(os.path.expanduser("~/.switch/deploy.json"))).get(sys.argv[1]) or "")
except Exception:
    print("")' "$1"
}
ref=${1:-main}
repo=$(git rev-parse --path-format=absolute --git-common-dir)
sha=$(git --git-dir="$repo" rev-parse "$ref^{commit}")
t0=$(date +%s)
mini=${SWITCH_SERVER:-$(key core)}
mini=${mini:-$(key server)}
# On the core's machine itself (a landing in its own repo.git): no push, no ssh.
here=''
[ -z "$mini" ] && [ "$repo" = "$(cd ~/.switch/repo.git 2>/dev/null && pwd -P)" ] && here=1
[ -n "$mini" ] || [ -n "$here" ] || { echo "No core machine: set SWITCH_SERVER, or core or server in ~/.switch/deploy.json" >&2; exit 1; }
# Without the hook's git environment, which would point the ship's git at repo.git.
on_server() {
  if [ -n "$here" ]; then
    env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR sh -c "$1"
  else
    ssh "$mini" "$1"
  fi
}

# Never backwards: a hook that lost the race to a newer landing finds main ahead and stops. Tasks
# land on the core machine's main as well as on this one's, so this main often lacks the newest of
# theirs: the two are merged (a clean merge only), the merge pushed and this main moved to it, whose
# own hook deploys it. One that conflicts is said loudly, since nothing of it deploys until merged.
# The core's main refuses a commit that fails the checks (scripts/land-check.sh): said, and nothing
# more, since a merge with it would fail them too. What the core's main took, this main follows
# without checking it again.
if [ -z "$here" ] && ! pushed=$(git --git-dir="$repo" push -q "$mini:.switch/repo.git" "$sha:refs/heads/main" 2>&1); then
  case $pushed in *"[land] REFUSED"*) echo "$pushed" | tail -15; echo "[deploy] FAILED: $mini refused $sha: it fails the checks"; exit 1 ;; esac
  git --git-dir="$repo" fetch -q "$mini:.switch/repo.git" "+refs/heads/main:refs/remotes/server/main"
  theirs=$(git --git-dir="$repo" rev-parse refs/remotes/server/main)
  # Ahead: this main follows it, so the next landing here merges onto the current main.
  if git --git-dir="$repo" merge-base --is-ancestor "$sha" "$theirs"; then
    SWITCH_LAND_UNCHECKED="$mini's main" git --git-dir="$repo" update-ref refs/heads/main "$theirs" "$sha" 2>/dev/null || true
    echo "[deploy] $sha superseded: the server's main is ahead"
    exit 0
  fi
  if tree=$(git --git-dir="$repo" merge-tree --write-tree "$theirs" "$sha" 2>/dev/null); then
    merged=$(git --git-dir="$repo" commit-tree "$tree" -p "$theirs" -p "$sha" -m "Merge main, as landed on $(hostname -s), into $mini's")
    if pushed=$(git --git-dir="$repo" push -q "$mini:.switch/repo.git" "$merged:refs/heads/main" 2>&1); then
      SWITCH_LAND_UNCHECKED="$mini's main took it" git --git-dir="$repo" update-ref refs/heads/main "$merged" "$sha" 2>/dev/null || true
      echo "[deploy] $sha merged with $mini's main ($(git --git-dir="$repo" rev-parse --short "$theirs")) as $merged, which deploys there"
      exit 0
    fi
    case $pushed in *"[land] REFUSED"*) echo "$pushed" | tail -15; echo "[deploy] FAILED: $sha merged with $mini's main fails the checks: merge it in and land again"; exit 1 ;; esac
    echo "[deploy] $sha: $mini's main moved again while it was merged; the next landing merges it"
    exit 1
  fi
  echo "[deploy] FAILED: $sha diverged from the server's main ($(git --git-dir="$repo" rev-parse --short "$theirs")) and doesn't merge cleanly: merge server/main into main"
  exit 1
fi

# The landing recorded as it reaches the server, for the pressure that pauses running turns
# (ship.sh): each landing that isn't live yet adds to it every minute it waits. Then, one ship at a
# time, whichever deploy has the turn ships main as it is then (every landing since the last ship, at
# once), unless it's live already or just failed (~/.switch/failed; `ship.sh <sha>` by hand retries
# it): one whose landing was overtaken still ships the newest, so a landing whose own deploy is gone
# never waits for the next. Its locks and logs as a Mac or Linux keeps them (scripts/os.sh).
# shellcheck disable=SC2029
on_server "if [ \"\$(uname -s)\" = Darwin ]; then L=~/Library/Logs/switch; lk() { /usr/bin/lockf -t \"\$1\" \"\$2\" sh -c \"\$3\"; }; else L=\${XDG_STATE_HOME:-~/.local/state}/switch/logs; lk() { flock -o -w \"\$1\" \"\$2\" sh -c \"\$3\"; }; fi
mkdir -p \"\$L\" && lk 600 ~/.switch/landings.lock 'echo \"\$(date +%s) $sha\" >> ~/.switch/landings' && lk 21600 ~/.switch/ship.lock '
  set -e
  [ -d ~/.switch/src ] || git clone -q ~/.switch/repo.git ~/.switch/src
  cd ~/.switch/src
  git fetch -q origin
  m=\$(git rev-parse origin/main)
  [ \"\$m\" = $sha ] || echo \"$sha superseded by \$m, which ships in its place\"
  [ \"\$m\" != \"\$(basename \"\$(readlink ~/.switch/current)\")\" ] || { echo \"\$m is live already\"; exit 0; }
  [ \"\$m\" != \"\$(cat ~/.switch/failed 2>/dev/null)\" ] || { echo \"\$m failed already; the next landing ships\"; exit 0; }
  git checkout -q --detach --force \$m
  git clean -qfd
  exec sh scripts/ship.sh \$m
' 2>&1 | tee -a \"\$L/ship.log\""
# The server prints DEPLOYED or FAILED; tee hides ssh's status, so read what it left: the release
# its core runs, there or on the core's own machine (ship.sh live).
live=$(on_server 'sh ~/.switch/src/scripts/ship.sh live')
if [ "$live" != "$sha" ]; then
  # A newer landing shipped in its place, or ships next (ship.sh next_round).
  if [ "$(on_server 'git -C ~/.switch/repo.git rev-parse main')" != "$sha" ]; then
    echo "[deploy] $sha superseded: a newer landing ships in its place"
    exit 0
  fi
  echo "[deploy] $sha not live on $mini (live: $live)"
  exit 1
fi
echo "[deploy] $sha live on $mini, $(($(date +%s) - t0)) s after push"
