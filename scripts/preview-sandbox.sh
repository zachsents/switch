#!/bin/sh
# The preview browser's sandbox on Linux, once per machine (sudo asks for the password):
#   preview-sandbox.sh [core's folder, default ~/.switch]
# Chromium sandboxes its renderers in unprivileged user namespaces, which Ubuntu (23.10 on) lets
# only programs whose AppArmor profile grants `userns` make; without one the headless shell quits
# ("No usable sandbox!") and every capture and /pdf fails. This adds that profile for the core's
# headless shells alone (any version under its preview folder), as Chromium's docs say and Ubuntu's
# own chrome profile does: the sandbox stays on and the machine's restriction stays as it is.
set -eu
[ "$(uname -s)" = Linux ] || exit 0
dir=$(cd "${1:-$HOME/.switch}" && pwd)
profile=/etc/apparmor.d/switch-preview
if [ -d /etc/apparmor.d ] && command -v apparmor_parser >/dev/null; then
  sudo tee "$profile" >/dev/null <<EOF
# The Switch core's preview browser (scripts/preview-sandbox.sh): its sandbox's user namespaces.
abi <abi/4.0>,
include <tunables/global>

profile switch-preview "$dir/preview/*/chrome-headless-shell-linux*/chrome-headless-shell" flags=(unconfined) {
  userns,

  include if exists <local/switch-preview>
}
EOF
  sudo apparmor_parser -r "$profile"
fi
# The check: the installed shell starts sandboxed.
for exe in "$dir"/preview/*/chrome-headless-shell-linux*/chrome-headless-shell; do
  [ -x "$exe" ] || continue
  tmp=$(mktemp -d)
  if "$exe" --headless=new --disable-gpu --user-data-dir="$tmp/profile" --dump-dom about:blank >/dev/null 2>"$tmp/err"; then
    echo "sandboxed: $exe"
  else
    tail -1 "$tmp/err" >&2
    rm -rf "$tmp"
    exit 1
  fi
  rm -rf "$tmp"
done
