#!/bin/sh
# A snapshot scripts/backup.sh made, put back into a folder, then checked against what the backup
# recorded: the brain whole and every event in it, every blob an event names, every extension's
# folder, the logins, every file; then a core started on it (as a canary: no extensions, pushes or
# autonomy) must serve its snapshot.
#   restore.sh <folder> [snapshot]   the newest snapshot unless one is named; <folder> must be new
#                                    or empty, never a live ~/.switch
# The image is <backups>/switch.sparsebundle (deploy.json's `backups`, or $SWITCH_BACKUPS), opened
# with the passphrase in the login keychain (ax.switch.backup), else hdiutil asks for it. A Linux
# core's backups are <backups>/snapshots, read as they are, or else its restic repository,
# <backups>/switch.restic (a pulled copy, on any machine with restic), its passphrase from
# ~/.config/switch/backup.pass or $RESTIC_PASSWORD_FILE, else restic asks. The core started is
# $SWITCH_BIN, else the live release's; $SWITCH_BIN=none skips it.
# On a new machine: restore into ~/.switch (the folder must not exist yet), then deploy, which
# builds the releases.
set -eu
S=$HOME/.switch
. "$(cd "$(dirname "$0")" && pwd)/os.sh"
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
expand() { case $1 in "~/"*) echo "$HOME/${1#\~/}" ;; *) echo "$1" ;; esac; }
say() { echo "[restore $(date +%H:%M:%S)] $*"; }
die() {
  say "FAILED: $*"
  exit 1
}

if [ -n "${SWITCH_WORK:-}${SWITCH_RUN:-}${SWITCH_EXTENSION:-}" ] && grep -q '"service-only"' "$S/config.json" 2>/dev/null; then
  die "Service host: run offline restores on a worker"
fi
to=${1:?usage: restore.sh <folder> [snapshot]}
want=${2:-}
[ ! -e "$to/brain.db" ] && [ ! -e "$to/brain.db.zst" ] || die "$to already holds a brain"
mkdir -p "$to"
[ -z "$(ls -A "$to")" ] || die "Restore needs an empty folder"
to=$(cd "$to" && pwd)
dest=${SWITCH_BACKUPS:-$(expand "$(conf backups)")}
[ -n "$dest" ] || die "No backups folder: set deploy.json's backups or SWITCH_BACKUPS"
IMG=$dest/switch.sparsebundle
rsync --version | grep -q '^rsync  *version 3' || die "rsync 3 is needed (brew install rsync)"
attached='' unpacked=''
if [ -d "$dest/snapshots" ] && [ ! -d "$IMG" ]; then
  # A Linux core's own folder of snapshots.
  MNT=$dest
elif [ -d "$dest/switch.restic" ] && [ ! -d "$IMG" ]; then
  # Its repository: the snapshot asked for (by its name, its tag there), else the newest, unpacked
  # beside the folder it goes to.
  command -v restic >/dev/null || die "restic is needed to open $dest/switch.restic"
  [ -n "${RESTIC_PASSWORD_FILE:-}" ] || [ ! -s "$HOME/.config/switch/backup.pass" ] || export RESTIC_PASSWORD_FILE=$HOME/.config/switch/backup.pass
  unpacked=$(mktemp -d "$(dirname "$to")/.switch-restore.XXXXXX")
  if [ -n "$want" ]; then
    restic -r "$dest/switch.restic" restore latest --tag "$want" --target "$unpacked" -q || die "Can't take $want out of $dest/switch.restic"
  else
    restic -r "$dest/switch.restic" restore latest --target "$unpacked" -q || die "Can't take a snapshot out of $dest/switch.restic"
  fi
  # One put in from inside itself (backup.sh, from Dec 9) has its files at the top: back under
  # snapshots/<its name, its tag>, as one put in by its path is.
  if [ -f "$unpacked/manifest" ]; then
    if [ -z "$want" ]; then
      want=$(restic -r "$dest/switch.restic" snapshots latest --json | python3 -c 'import json, sys; print(json.load(sys.stdin)[0]["tags"][0])') ||
        die "Can't read the newest snapshot's name in $dest/switch.restic"
    fi
    mkdir -p "$unpacked/.s/snapshots/$want"
    mv "$unpacked/manifest" "$unpacked/files" "$unpacked/.s/snapshots/$want/"
  fi
  found=$(find "$unpacked" -name manifest -path '*/snapshots/*' | head -1)
  [ -n "$found" ] || die "No snapshot in $dest/switch.restic"
  MNT=$(dirname "$(dirname "$(dirname "$found")")")
  want=$(basename "$(dirname "$found")")
else
[ -d "$IMG" ] || die "No image at $IMG"

# backup.sh's mount when it's open (hold backup.lock to keep it so); else a read-only one of ours.
MNT=$HOME/Library/Caches/ax.switch.backup/mnt
if ! mount | grep -qF " on $MNT ("; then
  MNT=$(mktemp -d "${TMPDIR:-/tmp}/switch-restore.XXXXXX")
  if security find-generic-password -s ax.switch.backup -a backups >/dev/null 2>&1; then
    security find-generic-password -s ax.switch.backup -a backups -w | tr -d '\n' |
      hdiutil attach -quiet -readonly -stdinpass -nobrowse -noautoopen -owners on -mountpoint "$MNT" "$IMG" ||
      die "Can't open $IMG"
  else
    hdiutil attach -quiet -readonly -nobrowse -noautoopen -owners on -mountpoint "$MNT" "$IMG" || die "Can't open $IMG"
  fi
  attached=1
fi
fi
core=''
cleanup() {
  [ -z "$core" ] || kill "$core" 2>/dev/null || true
  [ -z "$unpacked" ] || rm -rf "$unpacked"
  [ -z "$attached" ] || hdiutil detach -quiet "$MNT" 2>/dev/null || hdiutil detach -quiet -force "$MNT" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP

snap=${want:-$(ls -1 "$MNT/snapshots" | grep -v '\.partial$' | sort | tail -1)}
from=$MNT/snapshots/$snap
[ -n "$snap" ] && [ -f "$from/manifest" ] || die "No snapshot ${want:-in $IMG}"
m() { awk -v k="$1" '$1 == k { sub(/^[^ ]+ ?/, ""); print }' "$from/manifest"; }
say "restoring $snap (release $(m release)) to $to"

t0=$(date +%s)
rsync -aH "$from/files/" "$to/" || die "Copying files failed"
zstd -q -d "$to/brain.db.zst" -o "$to/brain.db" || die "Can't decompress the brain"
find "$to" -name .node_modules.tar.zst | while read -r a; do
  zstd -q -dc "$a" | tar -xf - -C "$(dirname "$a")" || die "Can't unpack $a"
  rm -f "$a" "$(dirname "$a")/.node_modules.sig"
done
[ -z "$(find "$to" -name .node_modules.tar.zst)" ] || die "Some node_modules wouldn't unpack"
say "copied in $(($(date +%s) - t0)) s: $(du -sh "$to" | cut -f1)"

bad=0
check() {
  if [ "$2" = "$3" ]; then
    say "ok    $1: $2"
  else
    say "WRONG $1: $2, backed up $3"
    bad=1
  fi
}
# Count before opening SQLite creates WAL side files. The archive replaces the DB one for one.
check "files" "$(find "$to" \( -type f -o -type l \) ! -path "$to/brain.db.zst" | wc -l | tr -d ' ')" "$(m files)"
if grep -Eq '^connections( |$)' "$from/manifest"; then
  python3 "$(dirname "$0")/connection-pair.py" verify "$to" "$(m connections)" ||
    die "Wrong connection store for restored brain"
fi
rm -f "$to/brain.db.zst"
check "brain" "$(sqlite3 -readonly "$to/brain.db" 'PRAGMA quick_check;')" ok
check "events" "$(sqlite3 -readonly "$to/brain.db" 'SELECT coalesce(max(seq), 0) FROM events;')" "$(m events)"
check "blobs" "$(find "$to/blobs" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')" "$(m blobs)"
# Every blob an event names (an attachment's `blob`), where the backup had it.
sqlite3 -readonly "$to/brain.db" "SELECT payload FROM events WHERE payload LIKE '%\"blob\":\"%';" |
  grep -oE '"blob":"[0-9a-f]{64}"' | cut -d'"' -f4 | sort -u >"$to/.named"
missing=0
while read -r h; do
  [ -f "$to/blobs/$h/data" ] || missing=$((missing + 1))
done <"$to/.named"
say "      blobs named in events: $(wc -l <"$to/.named" | tr -d ' '), not here: $missing"
rm -f "$to/.named"
check "extensions" "$(ls -1 "$to/extensions" 2>/dev/null | tr '\n' ' ')" "$(m extensions)"
check "logins" "$(find "$to/logins" -type f 2>/dev/null | wc -l | tr -d ' ')" "$(m logins)"
find "$to" -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) ! -path "$to/brain.db" | while read -r db; do
  r=$(sqlite3 -readonly "$db" 'PRAGMA quick_check;' 2>/dev/null || echo unreadable)
  [ "$r" = ok ] || say "WRONG ${db#"$to"/}: $r"
done | grep . && bad=1
for f in deploy.json config.json; do
  [ -f "$to/$f" ] || { say "WRONG $f: missing"; bad=1; }
done

[ "$bad" = 0 ] || die "Snapshot differs before recovery"
for f in "$to/keychain/connections.key" "$to/keychain/connections.key.pending" "$to/keychain"/connections.key.*.tmp; do
  [ ! -e "$f" ] && [ ! -L "$f" ] || die "Unexpected connection key or pending migration"
done
# Check the envelope against the restored rows, even when no canary runs.
if [ "$(sqlite3 -readonly "$to/brain.db" "SELECT count(*) FROM sqlite_schema WHERE name='connection_secrets'")" = 1 ] || [ -f "$to/keychain/connections.key.wrapped" ]; then
  bun "$(dirname "$0")/connection-store.ts" restore "$to" "${RESTIC_PASSWORD_FILE:-$HOME/.config/switch/backup.pass}" || die "Can't recover connection secrets"
fi

if [ "$OS" = Darwin ]; then bin=${SWITCH_BIN:-$S/current/Switch Host.app/Contents/MacOS/switch}; else bin=${SWITCH_BIN:-$S/current/switch}; fi
if [ "$bin" != none ] && [ -x "$bin" ]; then
  port=$(free_port)
  envs="SWITCH_DIR=$to SWITCH_CONFIG=$to/config.json SWITCH_BRAIN=$to/brain.db SWITCH_HOST=127.0.0.1 SWITCH_PORT=$port CLOCK_STATE=$to/clock.json SWITCH_CANARY=true"
  # shellcheck disable=SC2086
  env $envs "$bin" prepare >"$to/.restore-core.log" 2>&1 || { tail -3 "$to/.restore-core.log"; die "The brain wouldn't prepare"; }
  # shellcheck disable=SC2086
  env $envs "$bin" >>"$to/.restore-core.log" 2>&1 &
  core=$!
  health=$(dirname "$(dirname "$(dirname "$(dirname "$bin")")")")/health.ts
  [ -f "$health" ] || health=$(dirname "$bin")/health.ts
  [ -f "$health" ] || health=$S/current/health.ts
  served=1
  for _ in $(seq 150); do
    bun "$health" "http://127.0.0.1:$port" >/dev/null 2>&1 && { served=0; break; }
    sleep 0.4
  done
  kill "$core" 2>/dev/null || true
  wait "$core" 2>/dev/null || true
  core=''
  if [ "$served" = 0 ]; then
    say "ok    core: served its snapshot"
  else
    tail -3 "$to/.restore-core.log"
    say "WRONG core: didn't serve"
    bad=1
  fi
fi
[ "$bad" = 0 ] || die "$snap restored to $to with differences (above)"
say "$snap restored to $to whole in $(($(date +%s) - t0)) s"
