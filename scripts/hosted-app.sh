#!/bin/sh
# The desktop app for Mac as GitHub builds it (.github/workflows/desktop.yml): one commit's, compiled
# and bundled on a hosted Mac that's given the public commit and nothing else. Who it is (its id, its
# feed) and the Developer ID go on where the keys are, by what takes it: the deploy's app lane
# (ship.sh app) and a release (apps/desktop/scripts/release.sh).
#   hosted-app.sh start <sha>             its build, begun unless it has one: the run's id
#   hosted-app.sh take <run> <sha> <dir>  that build's Switch.app and app.entitlements put in <dir>,
#                                         refused unless they arrive whole and are <sha>'s
# The repository is GH_REPO (owner/repo).
set -eu
builds=repos/${GH_REPO:?owner/repo}/actions/workflows/desktop.yml

# Asked again when GitHub can't be reached: a build it did begin is found by its name.
start() {
  for _ in 1 2 3 4 5; do
    # Not one a newer build took the place of, nor one whose app GitHub has let go (after a day).
    if run=$(gh api "$builds/runs?event=workflow_dispatch&per_page=50" --jq "[.workflow_runs[] |
        select(.display_title == \"Desktop $1\" and .conclusion != \"cancelled\" and (.created_at | fromdate) > now - 72000)][0].id // empty") &&
      { [ -n "$run" ] || run=$(gh api -X POST "$builds/dispatches" -f ref=main -f "inputs[sha]=$1" -F return_run_details=true --jq .workflow_run_id); }; then
      echo "$run"
      return 0
    fi
    sleep 10
  done
  return 1
}

take() {
  run=$1 sha=$2 dir=$3
  sh "$(dirname "$0")/fetch-artifact.sh" "$run" app "$dir"
  tar -xf "$dir/app.tar" -C "$dir"
  rm "$dir/app.tar"
  # The commit it was made at, and the one compiled into the app: a build that kept an older binary
  # would be an update that never takes.
  [ "$(cat "$dir/revision")" = "$sha" ] && grep -aq "$sha" "$dir/Switch.app/Contents/MacOS/switch-gpui" ||
    { echo "run $run's app isn't $sha's" >&2; exit 1; }
}

case ${1:-} in
  start) start "${2:?usage: hosted-app.sh start <sha>}" ;;
  take) take "${2:?usage: hosted-app.sh take <run> <sha> <dir>}" "${3:?}" "${4:?}" ;;
  *) echo "usage: hosted-app.sh start <sha> | take <run> <sha> <dir>" >&2; exit 2 ;;
esac
