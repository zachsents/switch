#!/bin/sh
# A build Mac: compiles the desktop app (apps/desktop) for the deploy's app lane (ship.sh app),
# which runs where the core runs and signs, notarizes and publishes what comes back. Any Mac with
# Rust and Xcode's tools can be one; deploy.json's `builders` lists them in the order they're
# tried, so losing one loses only a build host.
#   build-mac.sh install <user@core>   once, on the Mac: the core's build key (~/.ssh/switch-build
#                                      there, made if it's missing) let in to run this alone
#   build-mac.sh                       what that key runs (SSH_ORIGINAL_COMMAND
#                                      "build <sha> <app id> <version> <feed>"): the source, a tar on
#                                      stdin, built with the source's own copy of this script; a tar
#                                      of Switchboard.app and its entitlements on stdout, unsigned
#                                      (ad hoc); the build's log on stderr
set -eu
export PATH="$HOME/.cargo/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
B=$HOME/.switch/gpui-build

install() {
  core=$1
  key=$(ssh "$core" 'test -f ~/.ssh/switch-build || ssh-keygen -q -t ed25519 -N "" -C switch-build -f ~/.ssh/switch-build; cat ~/.ssh/switch-build.pub')
  case $key in ssh-ed25519\ *) ;; *) echo "no key from $core" >&2; exit 1 ;; esac
  mkdir -p "$HOME/.switch/bin" "$HOME/.ssh"
  cp "$0" "$HOME/.switch/bin/build-mac.sh"
  line="restrict,command=\"sh $HOME/.switch/bin/build-mac.sh\" $key"
  touch "$HOME/.ssh/authorized_keys"
  grep -v ' switch-build$' "$HOME/.ssh/authorized_keys" >"$HOME/.ssh/authorized_keys.new" || true
  echo "$line" >>"$HOME/.ssh/authorized_keys.new"
  chmod 600 "$HOME/.ssh/authorized_keys.new"
  mv "$HOME/.ssh/authorized_keys.new" "$HOME/.ssh/authorized_keys"
  echo "$(hostname -s) builds for $core"
}

# The source in place of the last one's (the build tree, ~/.switch/gpui-target, stays), then built by
# the source's own copy of this script.
serve() {
  # shellcheck disable=SC2086
  set -- ${SSH_ORIGINAL_COMMAND:-}
  [ "${1:-}" = build ] && [ $# = 5 ] || { echo "refused: ${SSH_ORIGINAL_COMMAND:-nothing}" >&2; exit 1; }
  rm -rf "$B"
  mkdir -p "$B"
  tar -x -C "$B"
  exec sh "$B/scripts/build-mac.sh" build "$2" "$3" "$4" "$5"
}

# In the source's copy so even existing build Macs pick up the guard.
queue() {
  export CARGO_BUILD_JOBS=2
  # Wait for disk and load first, with no lock held; then take the lock and re-check once. If the
  # Mac stopped being ready meanwhile (75), the lock is released and the wait starts over.
  while :; do
    sh "$(dirname "$0")/desktop-ready.sh"
    rc=0
    /usr/bin/lockf -k "$HOME/.switch/heavy.lock" sh "$0" guarded "$@" || rc=$?
    [ "$rc" = 75 ] || exit "$rc"
  done
}

guarded() {
  READY_ONCE=1 sh "$(dirname "$0")/desktop-ready.sh" || exit $?
  build "$@"
}

build() {
  sha=$1 id=$2 version=$3 feed=$4
  # The shared build tree may be a link onto another drive, to spare a small internal disk. When it
  # can't be written there (the drive unplugged, or this process not let onto it), the build goes in
  # a tree of its own here rather than failing.
  target=$HOME/.switch/gpui-target
  if [ -L "$target" ] && ! { mkdir -p "$target/" && : >"$target/.writable" && rm -f "$target/.writable"; } 2>/dev/null; then
    target=$HOME/.switch/gpui-target.local
    echo "the build tree's drive can't be written; building in $target" >&2
  fi
  cd "$B/apps/desktop"
  CARGO_TARGET_DIR=$target SWITCH_APP_NAME=Switchboard SWITCH_APP_ID=$id SWITCH_APP_VERSION=$version \
    SWITCH_BUILD_HASH=$sha SWITCH_GPUI_UPDATES=$feed SWITCH_APP_SCHEME=switchboard \
    /usr/sbin/taskpolicy -c utility sh scripts/bundle.sh >&2
  COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata -C build -cf - Switchboard.app app.entitlements
}

case ${1:-} in
  guarded) shift; guarded "$@" ;;
  install) install "${2:?usage: build-mac.sh install <user@core>}" ;;
  build) shift; queue "$@" ;;
  *) serve ;;
esac
