#!/bin/sh
# A release for a Mac of its own, run on a Mac that can sign (scripts/sign.sh: rcodesign and the
# Developer ID's folder, as the core's machine keeps them): Switch.app, built by GitHub
# (scripts/hosted-app.sh), with the core inside it (src/platform/standalone.rs), signed with the
# deploy's Developer ID, notarized and stapled, as a disk image to hand someone, and as an update for
# the copies already out there:
#
#   <out>/Switch.dmg                    the installer
#   <out>/Switch-<version>.zip          the app, as ditto packs it, which the updater takes
#   <out>/update.json                   {"version","hash","url","sha256","sig"}, signed with the
#                                       feed's Ed25519 key (src/platform/update.rs checks it)
#
# Published, the release then gets Windows' (scripts/release-windows.sh): the installer, the zip
# and update-windows.json, built and signed on a GitHub runner, the manifest signed here.
#
# The app reads updates from the feed `releasesFeed` names, a folder whose update.json is the
# newest (GitHub Releases' https://github.com/<owner>/<repo>/releases/latest/download). With
# `releasesRepo` set, the three are published there as the latest release, v<version>, tagged on
# the commit (the source repository's, deploy.json's `repo`, whose clone ~/.switch/release-src
# builds it); without it they stay in <out>. The deploy's own Macs never read this feed: their app is the ship's (ship.sh app).
#
#   release.sh <version> [sha] [out]    e.g. release.sh 0.1.0 (sha: main on GitHub)
#
# Who this install is, in ~/.switch/deploy.json, never here; for releases: releasesFeed, releasesRepo, releaseAppId (default ax.switch.desktop),
# releaseHostId (default ax.switch.host), updateKey (the Ed25519 private key, PEM),
# extensionsRepo (owner/repo) and extensionsHide (what Setup offers from its extensions/).
set -eu
{
S=$HOME/.switch
LOGS=$HOME/Library/Logs/switch
conf() { plutil -extract "$1" raw -o - "$S/deploy.json" 2>/dev/null || true; }
expand() { case $1 in "~/"*) echo "$HOME/${1#\~/}" ;; *) echo "$1" ;; esac; }
FEED=${SWITCH_RELEASES_FEED:-$(conf releasesFeed)}
REPO=${SWITCH_RELEASES_REPO-$(conf releasesRepo)}
APP_ID=$(conf releaseAppId)
APP_ID=${APP_ID:-ax.switch.desktop}
HOST_ID=$(conf releaseHostId)
HOST_ID=${HOST_ID:-ax.switch.host}
UPDATE_KEY=$(expand "$(conf updateKey)")
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$LOGS"
say() { echo "[release $(date +%H:%M:%S)] $*"; }
behind() { /usr/sbin/taskpolicy -c utility "$@"; }

version=${1:?usage: release.sh <version> [sha] [out]}
echo "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { say "FAILED: a version is like 0.1.0"; exit 1; }
URL=$(conf repo)
[ -n "$URL" ] || { say "FAILED: ~/.switch/deploy.json needs repo, the repository's https URL"; exit 1; }
src=$S/release-src
# Its own clone of the repository (an old worktree of another repository's is replaced).
[ -d "$src/.git" ] || { rm -rf "$src" && git clone -q --no-checkout "$URL" "$src"; }
git -C "$src" remote set-url origin "$URL"
git -C "$src" fetch -q origin
sha=$(git -C "$src" rev-parse "${2:-origin/main}^{commit}")
out=${3:-$S/release-out}
NAME=Switch
if [ -n "$REPO" ] && gh release view "v$version" --repo "$REPO" >/dev/null 2>&1; then say "FAILED: v$version is out already"; exit 1; fi
missing=$(git -C "$src" show "$sha:scripts/sign.sh" | sh -s check)
[ -z "$missing" ] || { say "FAILED: can't sign here: $missing"; exit 1; }
[ -n "$FEED" ] || { say "FAILED: ~/.switch/deploy.json needs releasesFeed"; exit 1; }
[ -f "$UPDATE_KEY" ] || { say "FAILED: ~/.switch/deploy.json needs updateKey, a PEM file"; exit 1; }

git -C "$src" checkout -q --detach --force "$sha"
git -C "$src" clean -qfd
cd "$src"
behind bun install --frozen-lockfile --os=darwin --cpu=arm64 >/dev/null

# The core: built and bundled as the ship builds it, under the release's own id.
core=$(mktemp -d)/core
mkdir -p "$core"
say "building the core at $sha"
behind bun scripts/build-core.ts "$core" >"$LOGS/release-core.log" 2>&1
SWITCH_HOST_ID=$HOST_ID behind sh scripts/ship.sh bundle "$core" >>"$LOGS/release-core.log" 2>&1 || { tail -5 "$LOGS/release-core.log"; say "FAILED to sign the core"; exit 1; }

# The Ed25519 public key, raw, base64, which the app checks its feed with.
pub=$(bun -e '
const k = require("node:crypto").createPublicKey(require("node:fs").readFileSync(process.argv[1]))
process.stdout.write(Buffer.from(k.export({ format: "jwk" }).x, "base64url").toString("base64"))
' "$UPDATE_KEY")

GH_REPO=${URL#https://github.com/}
export GH_REPO=${GH_REPO%.git}
run=$(sh scripts/hosted-app.sh start "$sha")
say "building the app $version: https://github.com/$GH_REPO/actions/runs/$run"
gh run watch "$run" --exit-status --interval 30 >/dev/null || { say "FAILED to build the app (gh run view $run --log-failed)"; exit 1; }
built=$(mktemp -d)
sh scripts/hosted-app.sh take "$run" "$sha" "$built"
app=$built/$NAME.app
SWITCH_APP_NAME=$NAME SWITCH_APP_ID=$APP_ID SWITCH_APP_VERSION=$version SWITCH_APP_SCHEME=switchboard \
  SWITCH_GPUI_UPDATES=$FEED SWITCH_UPDATE_KEY=$pub \
  SWITCH_EXTENSIONS_REPO=$(conf extensionsRepo) SWITCH_EXTENSIONS_HIDE=$(conf extensionsHide) \
  sh apps/desktop/scripts/info.sh "$app"
ditto "$core/Switch Host.app" "$app/Contents/Resources/Switch Host.app"
rm -rf "$(dirname "$core")"
sh scripts/sign.sh app "$app" "$built/app.entitlements" || { say "FAILED to sign the app"; exit 1; }

rm -rf "$out" && mkdir -p "$out"
sh scripts/sign.sh notarize "$app" 30 >>"$LOGS/release-notary.log" 2>&1 || { say "FAILED: the app wasn't notarized ($LOGS/release-notary.log)"; exit 1; }
say "app notarized"

# The disk image: the app beside a link to Applications, signed, notarized, stapled.
stage=$(mktemp -d)
ditto "$app" "$stage/$NAME.app"
ln -s /Applications "$stage/Applications"
hdiutil create -quiet -volname "$NAME" -srcfolder "$stage" -ov -format UDZO "$out/$NAME.dmg"
rm -rf "$stage"
sh scripts/sign.sh file "$out/$NAME.dmg"
sh scripts/sign.sh notarize "$out/$NAME.dmg" 30 >>"$LOGS/release-notary.log" 2>&1 || { say "FAILED: the disk image wasn't notarized"; exit 1; }
say "disk image notarized"

# The update: the stapled app zipped, named and signed.
zip=$NAME-$version.zip
ditto -c -k --keepParent "$app" "$out/$zip"
sum=$(shasum -a 256 "$out/$zip" | cut -c1-64)
url=$FEED/$zip
[ -z "$REPO" ] || url=https://github.com/$REPO/releases/download/v$version/$zip
bun -e '
const [key, version, hash, url, sha256, to] = process.argv.slice(1)
const crypto = require("node:crypto")
const signed = `switch-update\n${version}\n${hash}\n${url}\n${sha256}`
const sig = crypto.sign(null, Buffer.from(signed), crypto.createPrivateKey(require("node:fs").readFileSync(key))).toString("base64")
require("node:fs").writeFileSync(to, JSON.stringify({ version, hash, url, sha256, sig }) + "\n")
' "$UPDATE_KEY" "$version" "$sha" "$url" "$sum" "$out/update.json"
rm -rf "$built"
say "$version built at $out"

if [ -n "$REPO" ]; then
  gh release create "v$version" --repo "$REPO" --target "$sha" --latest --title "Switch $version" \
    --notes "Mac: open $NAME.dmg and drag Switch to Applications (macOS 14 or later, Apple silicon). Windows: run $NAME-Setup.exe (Windows 10 or later, x64)." \
    "$out/$NAME.dmg" "$out/$zip" "$out/update.json" >/dev/null
  say "published: https://github.com/$REPO/releases/tag/v$version"
  # Windows: built and signed on GitHub's runner, its manifest signed here.
  SWITCH_APP_ID=$APP_ID SWITCH_APP_SCHEME=switchboard SWITCH_EXTENSIONS_REPO=$(conf extensionsRepo) SWITCH_EXTENSIONS_HIDE=$(conf extensionsHide) \
    sh "$src/apps/desktop/scripts/release-windows.sh" "$version" "$sha" "$REPO" "$FEED" "$pub" "$UPDATE_KEY"
fi
exit 0
}
