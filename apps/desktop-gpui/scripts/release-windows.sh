#!/bin/sh
# The Windows half of a release (release.sh runs it once the Mac's is out), on the core machine:
# the public repo's workflow (.github/workflows/windows-release.yml) builds the app, its core, the
# installer and the update's zip on a Windows runner, signs them (Artifact Signing, once the repo's
# variables name it) and adds them to the release; then here the zip is hashed and its manifest
# signed with the feed's Ed25519 key, which never leaves this machine, and added beside the Mac's:
#
#   Switch-Setup.exe               the installer (per user, no admin)
#   Switch-<version>-windows.zip   the app's folder, which the updater takes
#   update-windows.json            {"version","hash","url","sha256","sig"}, signed over
#                                  "switch-update-windows\n<version>\n<hash>\n<url>\n<sha256>"
#                                  (src/platform/update_windows.rs checks it)
#
#   release-windows.sh <version> <sha> <repo> <feed> <public key, base64> <private key PEM>
#   env: SWITCH_APP_ID, SWITCH_APP_SCHEME, SWITCH_EXTENSIONS_REPO, SWITCH_EXTENSIONS_HIDE
set -eu
version=${1:?version}; sha=${2:?sha}; repo=${3:?repo}; feed=${4:?feed}; pub=${5:?public key}; key=${6:?private key}
NAME=Switch
say() { echo "[release windows $(date +%H:%M:%S)] $*"; }

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# On main, not the tag: a cache is read only from its own ref and the default branch's, so the Rust
# build each release saves is there for the next one. The workflow checks out the tag itself.
gh workflow run windows-release.yml --repo "$repo" --ref main \
  -f version="$version" -f hash="$sha" -f feed="$feed" -f update_key="$pub" \
  -f app_id="${SWITCH_APP_ID:-ax.switch.desktop}" -f scheme="${SWITCH_APP_SCHEME-switchboard}" \
  -f extensions_repo="${SWITCH_EXTENSIONS_REPO:-}" -f extensions_hide="${SWITCH_EXTENSIONS_HIDE:-}"
run=""
for _ in $(seq 60); do
  run=$(gh run list --repo "$repo" --workflow windows-release.yml --event workflow_dispatch --json databaseId,createdAt,headBranch \
    --jq "[.[] | select(.headBranch == \"main\" and .createdAt >= \"$started\")][0].databaseId // empty")
  [ -n "$run" ] && break
  sleep 5
done
[ -n "$run" ] || { say "FAILED: the workflow didn't start"; exit 1; }
say "building on Windows: https://github.com/$repo/actions/runs/$run"
gh run watch "$run" --repo "$repo" --exit-status --interval 30 >/dev/null || { say "FAILED: https://github.com/$repo/actions/runs/$run"; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
zip=$NAME-$version-windows.zip
gh release download "v$version" --repo "$repo" --pattern "$zip" --dir "$tmp"
sum=$(shasum -a 256 "$tmp/$zip" | cut -c1-64)
url=https://github.com/$repo/releases/download/v$version/$zip
bun -e '
const [key, version, hash, url, sha256, to] = process.argv.slice(1)
const crypto = require("node:crypto")
const signed = `switch-update-windows\n${version}\n${hash}\n${url}\n${sha256}`
const sig = crypto.sign(null, Buffer.from(signed), crypto.createPrivateKey(require("node:fs").readFileSync(key))).toString("base64")
require("node:fs").writeFileSync(to, JSON.stringify({ version, hash, url, sha256, sig }) + "\n")
' "$key" "$version" "$sha" "$url" "$sum" "$tmp/update-windows.json"
gh release upload "v$version" "$tmp/update-windows.json" --repo "$repo" --clobber
say "published for Windows: https://github.com/$repo/releases/tag/v$version"
