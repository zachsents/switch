#!/bin/sh
# bundle.sh [cargo build args, e.g. --features shot]: builds the app for release and wraps it in
# build/ with its icon (assets/brand), its helpers (dictation, Quick Look) beside its binary, its
# Info.plist (scripts/info.sh, whose environment names it) and the microphone's entitlement.
# Open it to run it against the core this Mac's Switch config names.
#
# A test build sits beside the live app, under its own name and id. A release's is built by GitHub
# (.github/workflows/desktop.yml), then named and signed where the keys are (scripts/hosted-app.sh);
# here it's signed ad hoc, with build/app.entitlements. SWITCH_BUILD_HASH is its commit, compiled in.
set -eu
HERE=$(cd "$(dirname "$0")/.." && pwd)
cd "$HERE"
export SWITCH_BUILD_HASH="${SWITCH_BUILD_HASH:-$(git rev-parse HEAD 2>/dev/null || echo dev)}"
nice -n 10 cargo build --release "$@"
# Every worktree builds into one shared target (CARGO_TARGET_DIR); its app goes in this worktree.
TARGET=${CARGO_TARGET_DIR:-target}
mkdir -p build
APP="build/${SWITCH_APP_NAME:-Switch GPUI}.app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$TARGET/release/switch-gpui" "$APP/Contents/MacOS/switch-gpui"
cp "$TARGET/release/switch-dictation" "$TARGET/release/switch-quicklook" "$APP/Contents/MacOS/"
iconutil -c icns -o "$APP/Contents/Resources/icon.icns" assets/brand/icon.iconset
sh scripts/info.sh "$APP"
ENT="build/app.entitlements"
cat > "$ENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.device.audio-input</key><true/>
</dict></plist>
PLIST
codesign -s - --force --deep --entitlements "$ENT" "$APP" >/dev/null 2>&1 || true
echo "$HERE/$APP"
