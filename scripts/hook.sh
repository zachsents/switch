#!/bin/sh
# Git's reference-transaction hook for a checkout of Switch, and for the core machine's ~/.switch/repo.git:
# when main moves (a landing, from any worktree, or a push), deploys it in the background with main's
# own scripts/deploy.sh. Before it moves (prepared), main's scripts/land-check.sh runs the checks a
# deploy runs on the new commit, and a failure refuses the update: a broken commit never lands.
#   ln -sf "$PWD/scripts/hook.sh" "$(git rev-parse --git-common-dir)/hooks/reference-transaction"
# On the core's machine, every scripts/ship.sh installs it in ~/.switch/repo.git (a ship without it fails).
case $1 in committed | prepared) ;; *) exit 0 ;; esac
moved=$(grep ' refs/heads/main$') || exit 0
repo=$(git rev-parse --path-format=absolute --git-common-dir)
if [ "$1" = prepared ]; then
  new=$(echo "$moved" | awk '{ print $2 }' | tail -1)
  case $new in *[!0]*) ;; *) exit 0 ;; esac   # main deleted, or nothing
  check=$(mktemp "${TMPDIR:-/tmp}/switch-land-check.XXXXXX")
  git --git-dir="$repo" show main:scripts/land-check.sh >"$check" 2>/dev/null || { rm -f "$check"; exit 0; }
  sh "$check" "$repo" "$new" </dev/null
  rc=$?
  rm -f "$check"
  exit $rc
fi
if [ "$(uname -s)" = Darwin ]; then log=$HOME/Library/Logs/switch/deploy.log; else log=${XDG_STATE_HOME:-$HOME/.local/state}/switch/logs/deploy.log; fi
mkdir -p "$(dirname "$log")"
script=$(mktemp "${TMPDIR:-/tmp}/switch-deploy.XXXXXX")
git --git-dir="$repo" show main:scripts/deploy.sh > "$script" 2>/dev/null || exit 0
echo "[hook $(date '+%F %T')] main is $(git --git-dir="$repo" rev-parse --short main)" >> "$log"
# A session of its own: a landing from an agent's turn on the server outlives the core the ship stops.
# Without the turn's marks: the deploy is Switch's, not the turn's, so the sweep that stops what an
# ended work left (the macOS extension's strays) and the runaway stopper leave it be.
(cd "$repo" && GIT_DIR=$repo nohup env -u SWITCH_WORK -u SWITCH_EXTENSION perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh "$script" main >> "$log" 2>&1 </dev/null; rm -f "$script") &
# The checkout that has main out follows it when nothing in it is someone's work (its index is an
# earlier main and its files are that index). Moved by update-ref, main would leave it behind, its old
# index reading as staged changes that undo everything since: one commit there would land them.
wt=$(git --git-dir="$repo" worktree list --porcelain | awk '/^worktree /{w=substr($0,10)} $0=="branch refs/heads/main"{print w; exit}')
[ -n "$wt" ] && (
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
  cd "$wt" && tree=$(git write-tree 2>/dev/null) && git diff --quiet || exit 0
  base=$(git log --format='%H %T' -n 300 main | awk -v t="$tree" '$2==t{print $1; exit}')
  [ -n "$base" ] && git read-tree -m -u "$base" main
) >> "$log" 2>&1 &
exit 0
