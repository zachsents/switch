#!/bin/sh
# An app as GitHub builds it (.github/workflows/desktop.yml, iphone.yml): one commit's, compiled on a
# hosted Mac that's given the public commit and nothing else. Who it is and its signature go on where
# the keys are, by what takes it: the deploy's app lane (ship.sh app), a release
# (apps/desktop/scripts/release.sh), an upload to TestFlight (ios.sh).
#   hosted-app.sh start <sha> [app]             its build, begun unless it has one: the run's id
#   hosted-app.sh ended <run>                   how it came out (success, failure, cancelled), once it has
#   hosted-app.sh take <run> <sha> <dir> [app]  what it made, put in <dir>: refused unless it arrives
#                                               whole and is <sha>'s
# The app is its workflow's name: desktop, unless it's iphone. The repository is GH_REPO (owner/repo),
# else this checkout's.
set -eu
GH_REPO=${GH_REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}
export GH_REPO

# Asked again when GitHub can't be reached: a build it did begin is found by its name.
start() {
  sha=$1 builds=repos/$GH_REPO/actions/workflows/${2:-desktop}.yml
  for _ in 1 2 3 4 5; do
    # One under way or done, never one that failed or that a newer build took the place of, nor one
    # whose app GitHub has let go (after a day).
    if run=$(gh api "$builds/runs?event=workflow_dispatch&per_page=50" --jq "[.workflow_runs[] |
        select((.display_title | endswith(\" $sha\")) and (.conclusion == null or .conclusion == \"success\") and (.created_at | fromdate) > now - 72000)][0].id // empty") &&
      { [ -n "$run" ] || run=$(gh api -X POST "$builds/dispatches" -f ref=main -f "inputs[sha]=$sha" -F return_run_details=true --jq .workflow_run_id); }; then
      echo "$run"
      return 0
    fi
    sleep 10
  done
  return 1
}

# The core hears it from GitHub's webhook and holds each ask until then (packages/core/src/runs.ts), so
# nothing here looks on a clock; how it went is read from GitHub itself, so a post lost, or a core
# swapped as it was asked, only means asking again. The core is this machine's, or a script's own.
ended() {
  asked=$(date +%s)
  while [ $(($(date +%s) - asked)) -lt 7200 ]; do
    if how=$(gh api "repos/$GH_REPO/actions/runs/$1" --jq '.status + " " + (.conclusion // "")'); then
      case $how in "completed "*) echo "${how#completed }"; return 0 ;; esac
      echo "${SWITCH_TOKEN:+header = \"Authorization: Bearer $SWITCH_TOKEN\"}" |
        curl -sf -m 900 -K - "${SWITCH_URL:-http://127.0.0.1:4871}/runs/ended?run=$1" >/dev/null && sleep 1 && continue
    fi
    sleep 10
  done
  echo "run $1 hasn't ended in 2 hours" >&2
  return 1
}

take() {
  run=$1 sha=$2 dir=$3 app=${4:-desktop}
  sh "$(dirname "$0")/fetch-artifact.sh" "$run" app "$dir"
  tar -xf "$dir/app.tar" -C "$dir"
  rm "$dir/app.tar"
  # The commit it was made at and, for the desktop app, the one compiled into it: a build that kept an
  # older binary would be an update that never takes.
  if [ "$(cat "$dir/revision")" = "$sha" ] &&
    { [ "$app" != desktop ] || grep -aq "$sha" "$dir/Switch.app/Contents/MacOS/switch-gpui"; }; then
    return 0
  fi
  echo "run $run's app isn't $sha's" >&2
  return 1
}

usage="usage: hosted-app.sh start <sha> [app] | ended <run> | take <run> <sha> <dir> [app]"
case ${1:-} in
  start) start "${2:?$usage}" "${3:-}" ;;
  ended) ended "${2:?$usage}" ;;
  take) take "${2:?$usage}" "${3:?$usage}" "${4:?$usage}" "${5:-}" ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
