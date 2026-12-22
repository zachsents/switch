#!/bin/sh
# info.sh <app>: writes the bundle's Info.plist, which says who a build is; the app reads its own from
# there (src/platform/helpers.rs, named). The app is compiled in public, for no one, so a release's
# is written once it's back where it's signed (scripts/hosted-app.sh). From the environment:
#   SWITCH_APP_NAME      the app's name (default "Switch GPUI")
#   SWITCH_APP_ID        its bundle id (default switch.gpui.demo)
#   SWITCH_APP_VERSION   its version, which updates compare
#   SWITCH_APP_SCHEME    a URL scheme it opens ("switchboard" once it's the live app; none beside it,
#                        so links still open the live one)
#   SWITCH_GPUI_UPDATES  its update feed (none is the dev channel, which never updates)
#   SWITCH_UPDATE_KEY    the feed's Ed25519 public key: update.json is checked with it
#   SWITCH_EXTENSIONS_REPO, SWITCH_EXTENSIONS_HIDE  what Setup offers
set -eu
NAME=${SWITCH_APP_NAME:-Switch GPUI}
ID=${SWITCH_APP_ID:-switch.gpui.demo}
VERSION=${SWITCH_APP_VERSION:-0.1.0}
URLS=""
if [ -n "${SWITCH_APP_SCHEME:-}" ]; then
  URLS="<key>CFBundleURLTypes</key><array><dict><key>CFBundleURLName</key><string>$ID</string><key>CFBundleURLSchemes</key><array><string>$SWITCH_APP_SCHEME</string></array></dict></array>"
fi
# A video or a sound plays from the core's address (media.rs), through AVFoundation, which keeps
# App Transport Security: without this, a core at a plain-http name (a tailnet one) is refused.
cat > "${1:?usage: info.sh <app>}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>$NAME</string>
<key>CFBundleDisplayName</key><string>$NAME</string>
<key>CFBundleIdentifier</key><string>$ID</string>
<key>CFBundleExecutable</key><string>switch-gpui</string>
<key>CFBundleIconFile</key><string>icon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>NSLocationUsageDescription</key><string>Include approximate location with messages you send.</string>
<key>NSLocationWhenInUseUsageDescription</key><string>Include approximate location with messages you send.</string>
<key>NSMicrophoneUsageDescription</key><string>For dictation.</string>
<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoadsForMedia</key><true/></dict>
<key>SwitchUpdates</key><string>${SWITCH_GPUI_UPDATES:-}</string>
<key>SwitchUpdateKey</key><string>${SWITCH_UPDATE_KEY:-}</string>
<key>SwitchExtensionsRepo</key><string>${SWITCH_EXTENSIONS_REPO:-}</string>
<key>SwitchExtensionsHide</key><string>${SWITCH_EXTENSIONS_HIDE:-}</string>
$URLS
</dict></plist>
PLIST
