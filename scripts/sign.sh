#!/bin/sh
# Signs and notarizes Mac code with rcodesign (apple-codesign), on any machine, Linux included: the
# deploy's (scripts/ship.sh), the desktop app's lane and a release's. No Keychain: the Developer ID
# and the notary's API key are files, 0600, in ~/.switch/keychain/signing ($SWITCH_SIGNING), which
# the core's backups carry:
#   developer-id.p12    the Developer ID Application identity, that one alone (rcodesign reads the
#                       first key of a p12)
#   developer-id.pass   its password
#   notary.json         the App Store Connect API key (`rcodesign encode-app-store-connect-api-key`)
#
#   sign.sh check                  says what's missing, or nothing
#   sign.sh app <bundle> <ent>     every Mach-O in it, hardened, timestamped, with these entitlements;
#                                  each helper in Contents/MacOS named <bundle id>.<name>, as Xcode's
#                                  codesign signed them, so the designated requirement is the same
#   sign.sh file <path>            one file (a disk image), timestamped
#   sign.sh notarize <path> [min]  notarized (a bundle, a disk image) and stapled; fails when Apple
#                                  doesn't accept it within min minutes (default 5)
set -eu
K=${SWITCH_SIGNING:-$HOME/.switch/keychain/signing}
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

check() {
  command -v rcodesign >/dev/null || { echo "no rcodesign (apple-codesign) on $(hostname -s)"; return 0; }
  for f in developer-id.p12 developer-id.pass notary.json; do
    [ -s "$K/$f" ] || echo "no $K/$f on $(hostname -s)"
  done
}

key() { echo --p12-file "$K/developer-id.p12" --p12-password-file "$K/developer-id.pass"; }

plist_key() {
  python3 -c 'import plistlib, sys; print(plistlib.load(open(sys.argv[1], "rb")).get(sys.argv[2], ""))' "$1" "$2"
}

app() {
  bundle=${1%/} ent=$2
  id=$(plist_key "$bundle/Contents/Info.plist" CFBundleIdentifier)
  main=$(plist_key "$bundle/Contents/Info.plist" CFBundleExecutable)
  list=$(mktemp)
  find "$bundle" -type f -exec sh -c 'for f; do if file -b "$f" | grep -q "^Mach-O"; then echo "$f"; fi; done' sh {} + >"$list"
  # shellcheck disable=SC2046
  set -- $(key) --for-notarization -e "$ent"
  while IFS= read -r f; do
    rel=${f#"$bundle"/}
    [ "$rel" = "Contents/MacOS/$main" ] && continue
    case $rel in
      # A path with an @ in it (a package store's name@version) can't be named in a scoped setting,
      # which reads the @ as its own: signed alone first, which the bundle's signing keeps.
      *@*) rcodesign sign $(key) --for-notarization -e "$ent" "$f" >/dev/null 2>&1 || { rm -f "$list"; echo "FAILED to sign $rel"; return 1; } ;;
      Contents/MacOS/*) set -- "$@" -e "$rel:$ent" --binary-identifier "$rel:$id.$(basename "$rel")" ;;
      *) set -- "$@" -e "$rel:$ent" ;;
    esac
  done <"$list"
  rm -f "$list"
  out=$(rcodesign sign "$@" "$bundle" 2>&1) || { echo "$out" | tail -5; return 1; }
}

# rcodesign fails when Apple rejects it, doesn't answer in time, or there's no ticket to staple.
notarize() {
  if out=$(rcodesign notary-submit --api-key-file "$K/notary.json" --wait --max-wait-seconds $((${2:-5} * 60)) --staple "$1" 2>&1); then
    return 0
  fi
  echo "$out" | grep -v '^notary log> ' | tail -5
  return 1
}

case ${1:-} in
  check) check ;;
  app) app "$2" "$3" ;;
  # shellcheck disable=SC2046
  file) rcodesign sign $(key) --for-notarization "$2" >/dev/null ;;
  notarize) notarize "$2" "${3:-5}" ;;
  *) echo "usage: sign.sh check | app <bundle> <entitlements> | file <path> | notarize <path> [min]" >&2; exit 2 ;;
esac
