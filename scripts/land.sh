#!/bin/sh
# Lands this checkout's commits on main, on GitHub (the one repository), from a worktree of your own:
# main merged in, the commits scanned (scripts/leaks.sh), pushed to a branch of their own
# (land/<branch>) where the GitHub checks run (.github/workflows/check.yml: leaks, check), and once
# both pass, pushed to main. Main takes only a commit whose checks passed (the repository's ruleset),
# so when it moved meanwhile, the new main is merged in and checked again. The core's machine deploys
# main as it moves (scripts/deploy.sh); its deploy.log says `<sha> live` once it is.
#   sh scripts/land.sh      (bun run land)
set -eu
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(git rev-parse --show-toplevel)"
say() { echo "[land $(date +%H:%M:%S)] $*"; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { say "REFUSED: uncommitted changes; commit them first"; exit 1; }
branch=$(git symbolic-ref --short -q HEAD || git rev-parse --short HEAD)
ref=land/$(printf '%s' "$branch" | tr -c 'A-Za-z0-9._-' -)
command -v gh >/dev/null || { say "REFUSED: gh isn't installed (it reads the checks)"; exit 1; }

while :; do
  git fetch -q origin main
  if ! git merge-base --is-ancestor origin/main HEAD; then
    git merge -q --no-edit origin/main || { say "REFUSED: main doesn't merge cleanly: settle the conflicts, commit, and land again"; exit 1; }
  fi
  sha=$(git rev-parse HEAD)
  [ "$sha" != "$(git rev-parse origin/main)" ] || { say "main has $sha already"; exit 0; }
  sh scripts/leaks.sh range "origin/main..$sha" || { say "REFUSED: the commits above leak; rewrite them and land again"; exit 1; }
  git push -q -f origin "$sha:refs/heads/$ref"
  say "checking $sha on GitHub ($ref)"
  # Its run of the checks, once GitHub has started it.
  run=''
  for _ in $(seq 60); do
    run=$(gh run list --commit "$sha" --workflow check.yml --event push --json databaseId,headBranch \
      --jq "map(select(.headBranch == \"$ref\"))[0].databaseId // empty" 2>/dev/null || true)
    [ -z "$run" ] || break
    sleep 3
  done
  [ -n "$run" ] || { say "FAILED: GitHub started no checks for $sha in 3 min"; exit 1; }
  if ! gh run watch "$run" --exit-status --interval 10 >/dev/null 2>&1; then
    gh run view "$run" --log-failed 2>/dev/null | tail -40
    say "REFUSED: $sha fails the checks (gh run view $run --log-failed); fix it and land again"
    exit 1
  fi
  if out=$(git push -q origin "$sha:refs/heads/main" 2>&1); then
    git push -q origin --delete "$ref" 2>/dev/null || true
    say "$sha is on main; the core's machine deploys it"
    exit 0
  fi
  case $out in
    *"non-fast-forward"* | *"fetch first"*) say "main moved while $sha was checked: merging it in" ;;
    *) echo "$out"; say "FAILED: main refused $sha"; exit 1 ;;
  esac
done
