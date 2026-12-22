#!/bin/sh
# One artifact of a GitHub Actions run, checked and unzipped into a folder: fetch-artifact.sh <run>
# <name> <dir> (ship.sh's prepared build, hosted-app.sh's app). gh's own download restarts from zero
# whenever it's cut, and the deploy bounded it by wall time (300 s): on a link that carries GitHub's
# storage at 170 KB/s (the core's machine on its wifi, Dec 16) the 290 MB never arrived and every
# landing since failed with nothing said. This one resumes where it was and gives up only when it
# stalls or its tries are spent. What arrives is the run's own: its SHA-256 is the one GitHub took as
# the run uploaded it.
set -eu
run=${1:?usage: fetch-artifact.sh <run> <name> <dir>}
name=${2:?}
dir=${3:?}
slug=${GH_REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}
found=$(gh api "repos/$slug/actions/runs/$run/artifacts" --jq ".artifacts[] | select(.name == \"$name\") | \"\(.id) \(.digest)\"")
[ -n "$found" ] || { echo "no artifact $name on run $run" >&2; exit 1; }
id=${found%% *} digest=${found#* }
zip=$dir/$name.zip
tries=0
until [ -f "$zip.done" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 40 ] || { echo "artifact $name: still not through after $((tries - 1)) tries" >&2; exit 1; }
  # Its address is signed and short-lived: asked for again before each try.
  url=$(curl -s -D - -o /dev/null -H "Authorization: Bearer $(gh auth token)" \
    "https://api.github.com/repos/$slug/actions/artifacts/$id/zip" |
    awk -F': ' 'tolower($1) == "location" { print $2 }' | tr -d '\r')
  [ -n "$url" ] || { sleep 5; continue; }
  # A transfer under 20 KB/s for a minute is stalled: the next try resumes it.
  if curl -sS -f -C - --speed-limit 20000 --speed-time 60 -o "$zip" "$url"; then
    : >"$zip.done"
  fi
done
if command -v sha256sum >/dev/null; then sum=$(sha256sum "$zip"); else sum=$(shasum -a 256 "$zip"); fi
if [ "sha256:${sum%% *}" != "$digest" ]; then
  echo "artifact $name: sha256:${sum%% *} arrived, run $run uploaded $digest" >&2
  exit 1
fi
unzip -q -o "$zip" -d "$dir"
rm -f "$zip" "$zip.done"
