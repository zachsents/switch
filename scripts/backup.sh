#!/bin/sh
# A snapshot of every store in ~/.switch, to the backup disk ~/.switch/deploy.json names:
#   backups      the folder on it (an encrypted APFS disk image, switch.sparsebundle, is kept there)
#   backupsSize  the image's cap (default 40g), which old snapshots are dropped to stay under
# On Linux there's no such image: the snapshots are plain folders in <backups>/snapshots (0700, on
# the server's own disk beside the live stores), and each new one also goes into an encrypted
# restic repository, <backups>/switch.restic, whose passphrase is ~/.config/switch/backup.pass
# (0600; a first run makes both; keep a copy off this machine). The second copy pulls that
# repository: its files are only ever added and removed, never changed, so any disk keeps them.
# The image is compacted after each run, giving the disk back what it deleted. A disk too full for
# the image's room is a failure (snapshots are never dropped for it).
# The image's passphrase is in the login keychain (ax.switch.backup), never a file or a log; a first
# run makes both. Keep a copy off this machine: a restore elsewhere needs it.
# Inside, snapshots/<time>-<label>/files is ~/.switch as it was: what the release, the checkouts and
# the deploy's own brain copies rebuild is left out, every SQLite file is a consistent copy, the brain
# is brain.db.zst, and a file unchanged since the last snapshot is a hard link to it.
#   backup.sh <label> [brain]   brain: a copy to back up instead of the live one (the deploy's,
#                               taken before its migration)
# A deploy's (its label a commit) is skipped while the last snapshot is under an hour old: deploys
# come minutes apart, and each keeps its own copy in ~/.switch/backups meanwhile (compressed by the
# deploy's tidy, <brain>.zst, which is taken as it is once the copy is). Nothing of the brain's size
# lands on this disk: its consistent copy is made in the image, beside the snapshot.
# The core runs it (POST /backup, and nightly) at background priority under ~/.switch/backup.lock:
# it has the disk access. That lock keeps two of these apart and is no deploy's to wait for: a swap
# needs only that nothing holds the brain's WAL, so the live brain's copy (copy-brain) gives way to
# one, and the rest runs beside it. The core's restart leaves one with a scope of its own running
# (backup.ts), and cuts any other off, for the next to carry on from what it copied.
# $SWITCH_BACKUP_SINCE (epoch s): skipped when a snapshot finished since, while this one waited.
# One skipped ends with 79: it looked at nothing, so the core neither raises nor resolves by it.
# The last line of a failure says what's wrong; the core raises it to the agent.
#   backup.sh serve             a pull by the second copy (scripts/backup-pull.sh), over ssh
# scripts/restore.sh puts a snapshot back.
set -eu
S=${SWITCH_DIR:-$HOME/.switch}
OSSH=$(cd "$(dirname "$0")" && pwd)/os.sh
. "$OSSH"
SERVICE=ax.switch.backup
PASSFILE=$HOME/.config/switch/backup.pass
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$LOGS"
expand() { case $1 in "~/"*) echo "$HOME/${1#\~/}" ;; *) echo "$1" ;; esac; }
say() { echo "[backup $(date +%H:%M:%S)] $*" >>"$LOGS/backup.log"; }
fail() {
  say "FAILED: $*"
  echo "$*" >&2
  exit 1
}

label=${1:?usage: backup.sh <label> [brain]}
brain=${2:-$S/brain.db}
[ ! -e "$S/keychain/connections.key.pending" ] || fail "Connection migration incomplete"
if [ -f "$S/keychain/connections.key" ]; then
  [ -s "$S/keychain/connections.key.wrapped" ] || fail "Missing connection recovery envelope"
fi
# A deploy's copy held while it's read (below), a link beside it; a killed run's goes with the next.
hold=$(dirname "$brain")/.$(basename "$brain").hold
DEST=$(expand "$(conf backups)")
SIZE=$(conf backupsSize)
[ -n "$SIZE" ] || SIZE=40g
[ -n "$DEST" ] || fail "No backups folder in deploy.json"
# A folder on a volume that isn't mounted would land on the system disk instead.
case $DEST in
  /Volumes/*)
    vol=/Volumes/$(echo "${DEST#/Volumes/}" | cut -d/ -f1)
    if [ ! -d "$vol" ] || [ "$(dev "$vol")" = "$(dev /Volumes)" ]; then
      fail "The backup disk isn't mounted ($vol)"
    fi
    ;;
esac
mkdir -p "$DEST" 2>/dev/null || fail "Can't write to $DEST"
# macOS's own rsync (openrsync) breaks on --link-dest.
rsync --version | grep -q '^rsync  *version 3' || fail "rsync 3 is needed (brew install rsync)"
# A pull of the repository reads a view of it: hard links in <backups>/.pull-<time>-<pid>, made
# under backup.lock in a moment. Its files are only ever added or removed, never changed, so the
# view is the repository as it was then, while backups carry on beside the pull. Read under the
# lock instead, a paced pull of a deploy's 8 GB snapshot held it past an hour, and the next
# deploy's backup, waiting on it, gave up (Dec 19). A view a killed pull left goes after a day.
view() {
  find "$DEST" -maxdepth 1 -name '.pull-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
  [ -f "$DEST/switch.restic/config" ] || fail "No repository in $DEST to pull"
  v=$DEST/.pull-$(date +%Y%m%d%H%M%S)-$$
  mkdir -m 700 "$v"
  lk 3600 "$S/backup.lock" cp -al "$DEST/switch.restic" "$v/" ||
    { rm -rf "$v"; fail "Can't make a view of $DEST/switch.restic to pull (a backup held its lock an hour?)"; }
  echo "$v"
}
# A pull by the second copy (scripts/backup-pull.sh), the only thing its key may do: the repository
# read from a view, the image read while no backup writes it, or its word that it pulled.
if [ "$label" = serve ]; then
  cmd=${SSH_ORIGINAL_COMMAND:-}
  if [ "$cmd" = pulled ]; then
    date +%s >"$S/backup-pulled"
    exit 0
  fi
  if printf %s "$cmd" | grep -q '[^A-Za-z0-9 ._=/,-]'; then
    fail "A pull asked for something else"
  fi
  case $cmd in
    "rsync --server --sender "*" . switch.restic/")
      # From a view (below), the lock held only while it's made.
      v=$(view) || exit 1
      cd "$v"
      code=0
      # shellcheck disable=SC2086
      background "$(command -v rsync)" ${cmd#rsync } || code=$?
      rm -rf "$v"
      exit "$code"
      ;;
    "rsync --server --sender "*" . switch.sparsebundle/") ;;
    *) fail "A pull asked for something else" ;;
  esac
  # The image's bands change in place: it's read under the lock.
  cd "$DEST"
  # shellcheck disable=SC2086
  lk 3600 "$S/backup.lock" nice -n 19 "$(command -v rsync)" ${cmd#rsync }
  exit
fi
# A pull through an ssh that takes any command (scripts/backup-pull.sh's remote folder): `view`
# makes the repository's view and says where, `unview <it>` drops it once pulled.
if [ "$label" = view ]; then
  view
  exit 0
fi
if [ "$label" = unview ]; then
  case ${2:-} in
    "$DEST"/.pull-*) rm -rf "$2" ;;
    *) fail "Not a pull's view: ${2:-}" ;;
  esac
  exit 0
fi
# Deploys come minutes apart: one an hour reaches the image. Asked first: the brain of one that
# waited out a nightly may be gone, two deploys later.
since=${SWITCH_BACKUP_SINCE:-}
if printf %s "$label" | grep -qE '^[0-9a-f]{40}$'; then
  since=$(($(date +%s) - ${SWITCH_BACKUP_EVERY:-3600}))
fi
last=$(cat "$S/backup-last" 2>/dev/null || echo 0)
if [ -n "$since" ] && [ "$last" -gt "$since" ]; then
  say "$label: skipped, the last snapshot is $((($(date +%s) - last) / 60)) min old"
  exit 79
fi
[ -f "$brain" ] || [ -f "$brain.zst" ] || fail "No brain at $brain"
# A run killed outright leaves its work folder, a deploy's brain held by a link beside it and the
# brain's copy in the image; backup.lock means none other is running.
rm -rf "${TMPDIR:-/tmp}"/switch-backup.*
rm -f "$S/backups"/.*.hold

t0=$(date +%s)
say "$label: start"
# Each step logged as it starts, with how long the last one took: a core stall's moment names the
# step that ran then (the freezes during the Dec 13 19:59 backup could be told from no step's lines).
step_at=$t0
step_name=setup
# step <name> ends the running step and starts <name>; step_end ends the last one.
step() {
  next=${1:?step takes the name of the step that starts}
  now=$(date +%s)
  say "step $step_name done in $((now - step_at)) s, $next starts"
  step_at=$now
  step_name=$next
}
step_end() {
  now=$(date +%s)
  say "step $step_name done in $((now - step_at)) s"
  step_at=$now
}
gb() { awk -v k="$1" 'BEGIN { printf "%.1f GB", k / 1048576 }'; }
# Free space on the disk the backups are on, in KB.
host_free() { df -k "$DEST" | awk 'NR == 2 { print $4 }'; }
if [ "$OS" != Darwin ]; then
  # The snapshots are a plain folder; the cap is backupsSize, against what they hold (each file
  # once, however many snapshots link it).
  MNT=$DEST
  mkdir -p "$MNT/snapshots"
  chmod 700 "$DEST"
  attached=''
  CAP=$(echo "$SIZE" | awk '{ n = $1 + 0; u = tolower(substr($1, length($1))); m = u == "t" ? 1073741824 : u == "g" ? 1048576 : u == "m" ? 1024 : 1; print int(n * m) }')
  REPO=$DEST/switch.restic
  command -v restic >/dev/null || fail "restic is needed (apt install restic)"
  if [ ! -s "$PASSFILE" ]; then
    [ ! -e "$REPO" ] || fail "No passphrase for $REPO ($PASSFILE)"
    mkdir -p "$(dirname "$PASSFILE")"
    (umask 077 && openssl rand -hex 32 >"$PASSFILE") || fail "Can't keep the backup passphrase in $PASSFILE"
  fi
  if [ ! -e "$REPO/config" ]; then
    RESTIC_PASSWORD_FILE=$PASSFILE restic -r "$REPO" init -q >/dev/null || fail "Can't make $REPO"
    say "made $REPO (encrypted)"
  fi
  compact() { :; }
  # What the snapshots hold, kept in .snapshots-used with the folder's entries it was counted for.
  # du over every snapshot walks millions of paths, and it ran on each prune step and twice more at
  # the end: its metadata reads, which ionice can't hold back under mq-deadline, saturated the disk
  # the core's writes wait on, and the core's thread stalled 1.0 to 1.6 s (Dec 13 18:47 to 18:53),
  # 9 s once (17:44), each while a backup's du ran. A drop or a new snapshot adjusts it by what only
  # that one holds (each file once, however many snapshots link it, as du counts); anything else
  # that changed the folder is counted again whole.
  # Its brain.db.zst is counted too, whatever its links: it's only ever its own (never linked from
  # another snapshot), but a deploy's is a link to the deploy's .zst, so it had two links when the
  # snapshot was added and wasn't counted, then one once tidy dropped the deploy's, and was taken
  # off when the snapshot went: each deploy's snapshot left the count 1.5 GB short, and by Dec 19 it
  # said 29 GB of the 60 GB cap held what was really 60 GB, so no snapshot was dropped for room and
  # the disk under it fell to 3.6 GB free. The count from then (.snapshots-used) is never read.
  rm -f "$DEST/.snapshots-used"
  USEDF=$DEST/.snapshots-held
  entries() { ls -1A "$MNT/snapshots" | LC_ALL=C sort | tr '\n' /; }
  counted() { [ -f "$USEDF" ] && [ "$(sed -n 2p "$USEDF")" = "${1:-$(entries)}" ]; }
  used() {
    if counted; then
      sed -n 1p "$USEDF"
    else
      kb=$(du -sk "$MNT/snapshots" | cut -f1)
      printf '%s\n%s\n' "$kb" "$(entries)" >"$USEDF"
      echo "$kb"
    fi
  }
  # What only this snapshot holds, in KB: its folders, its brain and its files no other snapshot links.
  only() { find "$1" \( -type d -o -links 1 -o -path "$1/files/brain.db.zst" \) -printf '%k\n' | awk '{ s += $1 } END { print s + 0 }'; }
fi
IMG=$DEST/switch.sparsebundle
[ "$OS" = Darwin ] || IMG=$REPO
if [ "$OS" = Darwin ]; then
pass=$(security find-generic-password -s "$SERVICE" -a backups -w 2>/dev/null || true)
if [ -z "$pass" ]; then
  [ ! -e "$IMG" ] || fail "No passphrase for $IMG in the keychain ($SERVICE)"
  pass=$(openssl rand -hex 32)
  # Through stdin, so it's in no process's arguments. Only the security tool reads it back.
  printf 'add-generic-password -s %s -a backups -l "Switch backups" -T /usr/bin/security -w %s\n' "$SERVICE" "$pass" |
    security -i >/dev/null 2>&1 || fail "Can't keep the backup passphrase in the keychain"
  [ "$(security find-generic-password -s "$SERVICE" -a backups -w 2>/dev/null)" = "$pass" ] ||
    fail "Can't keep the backup passphrase in the keychain"
fi
if [ ! -e "$IMG" ]; then
  printf %s "$pass" | hdiutil create -quiet -size "$SIZE" -type SPARSEBUNDLE -fs APFS \
    -encryption AES-256 -stdinpass -volname "Switch backups" "$IMG" || fail "Can't make $IMG"
  say "made $IMG ($SIZE, encrypted)"
fi
# Mounted where nothing else looks; one a killed run left attached is used as it is.
MNT=$HOME/Library/Caches/$SERVICE/mnt
mkdir -p "$MNT"
attached=''
# The image's cap, as it was made (its Info.plist, readable without the passphrase), in KB.
CAP=$(($(plutil -extract size raw -o - "$IMG/Info.plist" 2>/dev/null || echo 0) / 1024))
# The image keeps what it deleted (a snapshot, the brain's copy) on the disk until it's compacted,
# which it can be only while detached: after each run, and before one when the disk is low. The
# passphrase goes through stdin, as for attaching. A failed compact is logged, and fails nothing.
compact() {
  mount | grep -qF " on $MNT (" && return 0
  before=$(du -sk "$IMG" 2>/dev/null | cut -f1)
  t=$(date +%s)
  out=$(mktemp "${TMPDIR:-/tmp}/switch-backup-compact.XXXXXX")
  p=$(security find-generic-password -s "$SERVICE" -a backups -w 2>/dev/null || true)
  if printf %s "$p" | hdiutil compact -stdinpass "$IMG" >"$out" 2>&1; then
    p=''
    after=$(du -sk "$IMG" 2>/dev/null | cut -f1)
    say "compacted the image in $(($(date +%s) - t)) s: $(gb $((${before:-0} - ${after:-0}))) freed, $(gb "${after:-0}") on the disk, $(gb "$(host_free)") free there"
  else
    p=''
    say "compacting the image failed: $(grep -v '^$' "$out" | tail -1)"
  fi
  rm -f "$out"
}
# This run's brain copy goes in the image first: with less than that and a margin on the disk, what
# the image deleted is given back before it opens.
need=$(($(size "$S/brain.db") / 1024 + 2097152))
if [ "$(host_free)" -lt "$need" ] && ! mount | grep -qF " on $MNT ("; then
  compact
  [ "$(host_free)" -ge "$need" ] ||
    fail "The backup disk ($DEST) has $(gb "$(host_free)") free, and a snapshot needs about $(gb "$need"): free some space on it"
fi
if ! mount | grep -qF " on $MNT ("; then
  printf %s "$pass" | hdiutil attach -quiet -stdinpass -nobrowse -noautoopen -owners on -mountpoint "$MNT" "$IMG" ||
    fail "Can't open $IMG"
  attached=1
fi
# Spotlight never indexes it: each snapshot is hundreds of thousands of new paths, and indexing them
# competes with the core for the disk. Turning off a disk image's index needs no admin.
mdutil -i off "$MNT" >/dev/null 2>&1 || true
pass=''
fi
work=$(mktemp -d "${TMPDIR:-/tmp}/switch-backup.XXXXXX")
# Detached, if this run attached it, and compacted then; once, at the end or on the way out.
done_() {
  rm -rf "$work"
  rm -f "$hold"
  [ -n "$attached" ] || return 0
  attached=''
  if hdiutil detach -quiet "$MNT" 2>/dev/null || hdiutil detach -quiet -force "$MNT" 2>/dev/null; then
    # Stopped (a deploy restarts the core): the next run compacts it.
    [ -n "$stopping" ] || compact
  else
    say "the image didn't detach, so it isn't compacted"
  fi
}
stopping=''
trap done_ EXIT
trap 'stopping=1; exit 1' INT TERM HUP

SNAP=$MNT/snapshots
# A snapshot keeps each copied folder's own mode, and a folder its owner can't write (a tool's
# read-only temp tree) can't be emptied: made writable first, so dropping it never fails.
drop() {
  adjust=''
  if [ "$OS" != Darwin ] && [ "$(dirname "$1")" = "$SNAP" ] && counted; then
    kb=$(used)
    freed=$(only "$1")
    adjust=1
  fi
  chmod -R u+w "$1" 2>/dev/null || true
  rm -rf "$1"
  [ -z "$adjust" ] || printf '%s\n%s\n' $((kb - freed)) "$(entries)" >"$USEDF"
}
mkdir -p "$SNAP"
rm -f "$SNAP"/.brain.db*
# What a run cut short (a deploy restarts the core that runs it) copied is carried on from.
partial=$(ls -1d "$SNAP"/*.partial 2>/dev/null | sort | tail -1)
if [ -n "$partial" ]; then
  drop "$SNAP/.resume"
  mv "$partial" "$SNAP/.resume"
  for p in "$SNAP"/*.partial; do [ ! -e "$p" ] || drop "$p"; done
fi

# Room left in the image, as a percentage of its cap: what's used in it against the cap, never
# df's free space, which is no more than the disk under it has left (a full disk is no reason to
# drop a snapshot: dropping one doesn't give the disk anything back until the image is compacted).
[ "$OS" != Darwin ] || used() { df -k "$MNT" | awk 'NR == 2 { print $3 }'; }
[ "$CAP" -gt 0 ] || CAP=$(df -k "$MNT" | awk 'NR == 2 { print $2 }')
free_pct() { echo $(((CAP - $(used)) * 100 / CAP)); }
# Why a step failed, from what its tool said (a file): its "No space left on device" when it said
# one (rsync's last line is then only the broken pipe it left), with what the image has left, or
# else its last line.
why() {
  e=$(grep -m1 'No space left on device' "$1" 2>/dev/null || grep -v '^$' "$1" 2>/dev/null | tail -1)
  case $e in
    *"No space left on device"*)
      e="$e: the backup image is full, $(gb "$((CAP - $(used)))") left of its $(gb "$CAP")"
      ;;
  esac
  printf %s "${e:-no reason given}"
}
snapshots() { ls -1 "$SNAP" | grep -v '\.partial$' | sort; }
# The newest 5, each of the last 14 days' newest and each of the last 8 weeks' newest are kept;
# then the oldest go while the image is less than a fifth free (never the newest).
prune() {
  keep=$work/keep
  snapshots | tail -5 >"$keep"
  snapshots | sort -r | awk -v d="$(days_ago 13)" '{ day = substr($0, 1, 8) } day >= d && !seen[day]++' >>"$keep"
  snapshots | sort -r | while read -r s; do
    echo "$(week_of "${s%%-*}") $s"
  done | awk -v w="$(weeks_ago 7)" '$1 >= w && !seen[$1]++ { print $2 }' >>"$keep"
  snapshots | while read -r s; do
    grep -qxF "$s" "$keep" || { drop "${SNAP:?}/$s"; say "dropped $s"; }
  done
  while [ "$(free_pct)" -lt 20 ] && [ "$(snapshots | wc -l)" -gt 1 ]; do
    s=$(snapshots | head -1)
    drop "${SNAP:?}/$s"
    say "dropped $s for room"
  done
}
step measure
prune

name=$(date +%Y%m%d-%H%M%S)-$label
new=$SNAP/$name.partial
prev=$(snapshots | tail -1)
if [ -d "$SNAP/.resume" ]; then
  mv "$SNAP/.resume" "$new"
  rm -f "$new/manifest" "$new/files/brain.db.zst"
fi
mkdir -p "$new/files"

# The retired landing checkout's dependencies are rebuildable too. Keep the checkout itself.
step copy-files
# Folders the walks below never go into: what's left out, and node_modules, packed on its own.
prune_dirs() {
  find "$S" \( -path "$S/releases" -o -path "$S/src" -o -path "$S/clone" -o -path "$S/release-src" -o -path "$S/backups" \
    -o -path "$S/canary" -o -path "$S/canary-brain" -o -path "$S/updates-gpui" -o -path "$S/updates-gpui.old" \
    -o -path "$S/iphone-builds" -o -path "$S/preview" -o -path "$S/procs" -o -path "$S/current" \
    -o -path "$S/land-check/node_modules" -o -path "$S/extensions/*/pkg" "$@"
}

# Left out: what a deploy rebuilds (releases, checkouts, the update feed, builds), each extension's
# pkg (installed again from its source whenever it starts), its own brain
# copies (backups/, the canary and its brain, kept between deploys: copied, it was a 6 GB
# VACUUM INTO each run, Dec 10 14:15), what lasts only while running (procs, locks), the browser a page is
# previewed in, every SQLite file and every node_modules folder, both copied on their own below.
# And any folder that says it's a cache (a CACHEDIR.TAG in it, as cargo writes in each build tree),
# wherever it is: a build tree pointed into ~/.switch is tens of GB, and would fill the image.
cat >"$work/exclude" <<'EOF'
/releases/
/current
/src/
/clone/
/release-src/
/backups/
/keychain/connections.key
/keychain/connections.key.*.tmp
/canary/
/canary-brain/
/updates-gpui/
/updates-gpui.old/
/iphone-builds/
/preview/
/procs/
/fetch/
/blobs/tmp/
/extensions/*/pkg/
node_modules/
.node_modules.*
*.lock
*.db
*.db-wal
*.db-shm
*.db-journal
*.sqlite
*.sqlite-wal
*.sqlite-shm
*.sqlite3
EOF
pair=''
if [ "$OS" = Linux ] && [ "$brain" != "$S/brain.db" ]; then
  pair=$brain.connections
  [ -d "$pair" ] && [ -f "$brain.zst" ] && [ ! -e "$brain" ] || fail "Missing deploy pair"
  service=$(python3 -c 'import os; print(os.environ.get("SWITCH_KEYCHAIN", "switch-connections").encode().hex())')
  [ -n "$service" ] || fail "Missing connection service"
  printf '/keychain/%s\n/keychain/%s.retiring\n/keychain/connections.key.*\n' "$service" "$service" >>"$work/exclude"
fi
# Each cache's folder, from ~/.switch, as a pattern that matches only it (its wildcards escaped).
prune_dirs -o -name node_modules \) -prune -o -type f -name CACHEDIR.TAG -print |
  while read -r tag; do
    rel=$(dirname "${tag#"$S"/}")
    printf '/%s/\n' "$(printf %s "$rel" | sed 's/[][*?\\]/\\&/g')"
  done >>"$work/exclude"
link=''
[ -z "$prev" ] || link=--link-dest=$SNAP/$prev/files
# The files' copy at the brain copy's pace (SWITCH_BACKUP_MIB), when it's given one. ionice holds
# nothing back under mq-deadline: Dec 19 10:34 to 10:44 a deploy's snapshot copied 5.8 GB of new
# blobs (no earlier snapshot to link them to) as fast as the disk took them, the core's brain writes
# waited on it 1 to 7.8 s each, and its thread stalled with them.
pace=''
[ -z "${SWITCH_BACKUP_MIB:-}" ] || pace=--bwlimit=$((SWITCH_BACKUP_MIB * 1024))
rc=0
# shellcheck disable=SC2086
# Sockets and devices only mean something while their process runs: -a without -D.
# --delete-excluded: a run carried on from (.resume) drops what it copied that's left out now.
rsync -rlptgoH $pace --delete --delete-excluded --exclude-from="$work/exclude" $link "$S/" "$new/files/" 2>"$work/rsync.err" || rc=$?
# Files that went while they were copied (a log rotated, a build replaced) are fine: 24, or 23
# when every error is a file not found (openrsync says no more).
gone=''
if [ "$rc" = 24 ] || { [ "$rc" = 23 ] && ! grep 'error:' "$work/rsync.err" | grep -qv ' (2)'; }; then
  gone=1
fi
if [ "$rc" != 0 ] && [ -z "$gone" ]; then
  tail -3 "$work/rsync.err" >>"$LOGS/backup.log"
  fail "Copying files failed: $(why "$work/rsync.err")"
fi

step pack-modules
# A node_modules folder (an extension's packages: most of the files) as one archive beside it,
# .node_modules.tar.zst, made again only when its files changed (.node_modules.sig): a snapshot
# links a few hundred thousand fewer files. restore.sh unpacks them. One in a folder left out (a
# cache) isn't in the snapshot's copy of it, and isn't packed.
prune_dirs \) -prune -o -type d -name node_modules -prune -print >"$work/modules"
packed=0
: >"$work/module-files"
while read -r d; do
  rel=$(dirname "${d#"$S"/}")
  at=$new/files/$rel
  [ -d "$at" ] || continue
  if [ "$OS" = Darwin ]; then
    find "$d" \( -type f -o -type l \) -print0 | xargs -0 stat -f '%N %z %m' >"$work/list" 2>/dev/null || true
  else
    find "$d" \( -type f -o -type l \) -printf '%p %s %T@\n' >"$work/list" 2>/dev/null || true
  fi
  grep -c '' "$work/list" >>"$work/module-files" || true
  sig=$(shasum <"$work/list" | cut -c1-40)
  if [ "$(cat "$at/.node_modules.sig" 2>/dev/null)" = "$sig" ] && [ -f "$at/.node_modules.tar.zst" ]; then
    continue
  fi
  rm -f "$at/.node_modules.tar.zst" "$at/.node_modules.sig"
  if [ -n "$prev" ] && [ "$(cat "$SNAP/$prev/files/$rel/.node_modules.sig" 2>/dev/null)" = "$sig" ]; then
    ln "$SNAP/$prev/files/$rel/.node_modules.tar.zst" "$at/.node_modules.tar.zst"
  else
    tar -cf - -C "$(dirname "$d")" node_modules 2>/dev/null | zstd -q -T0 -3 -o "$at/.node_modules.tar.zst" ||
      fail "Can't pack $rel/node_modules"
    packed=$((packed + 1))
  fi
  echo "$sig" >"$at/.node_modules.sig"
done <"$work/modules"

step copy-dbs
# SQLite files: each a consistent copy (VACUUM INTO reads one transaction), the brain compressed.
# A copy of brain size passes the file cache by (uncached, os.sh).
sq() { printf %s "$1" | sed "s/'/''/g"; }
prune_dirs -o -name node_modules \) -prune -o -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) -print >"$work/dbs"
while read -r db; do
  rel=${db#"$S"/}
  [ "$rel" != brain.db ] || continue
  # In a folder left out (a cache): the copy of the files left it out too.
  [ -d "$(dirname "$new/files/$rel")" ] || continue
  sqlite3 "$db" "VACUUM INTO '$(sq "$new/files/$rel")';" 2>"$work/db.err" || {
    # Not SQLite after all, or not readable as one: copied as it is.
    cp -p "$db" "$new/files/$rel" || fail "Can't copy $rel: $(tail -1 "$work/db.err")"
  }
done <"$work/dbs"
# The brain, compressed into the snapshot, the image the only place a copy of it is made. A deploy's
# copy (taken at rest, checkpointed) is held by a hard link first, an instant that costs nothing,
# since the deploy's tidy compresses it meanwhile: it's compressed as it is, or once tidy has,
# its .zst taken as it is, tested where it landed as a stream (nothing of the brain's size is
# written), its head the one tidy wrote beside it (<brain>.head; one compressed before tidy wrote
# heads is read through a copy in the image). The live brain, or a copy with a WAL beside it, is
# compacted into the image first (VACUUM INTO reads one transaction).
step copy-brain
copy=$SNAP/.brain.db
head=''
# A deploy's copy is held beside itself (a link can't leave its disk: the work folder may be on
# another, as /tmp is tmpfs on Linux), or read where it is on a disk without hard links. One that
# isn't there at all is a failure, never the live brain's path: sqlite3 would make an empty file of
# its name, and the deploy's tidy would compress that over the copy's .zst.
held() {
  rm -f "$hold"
  if ln "$1" "$hold" 2>/dev/null; then echo "$hold"; elif [ -f "$1" ]; then echo "$1"; else return 1; fi
}
deploys=''
[ "$brain" = "$S/brain.db" ] || [ -s "$brain-wal" ] || deploys=1
if [ -n "$deploys" ] && read=$(held "$brain"); then
  (set -o pipefail; uncached in "$read" | zstd -q -T0 -10 -c | uncached out "$new/files/brain.db.zst") 2>"$work/zstd.err" ||
    fail "Can't compress the brain: $(why "$work/zstd.err")"
elif [ -n "$deploys" ] && zst=$(held "$brain.zst"); then
  head=$(cat "$brain.head" 2>/dev/null || true)
  case $head in '' | *[!0-9]*) head='' ;; esac
  # Linked where the image shares its disk (Linux's snapshots folder): a .zst is never written again
  # in place (tidy writes a .part and renames it), and copying its 800 MB held the live core's page
  # reads behind the writes, its thread waiting on the disk most of 25 s (Dec 10 13:34).
  rm -f "$new/files/brain.db.zst"
  ln "$zst" "$new/files/brain.db.zst" 2>/dev/null ||
    (set -o pipefail; uncached in "$zst" | uncached out "$new/files/brain.db.zst") 2>"$work/cp.err" ||
    fail "Can't copy $brain.zst into the backup image: $(why "$work/cp.err")"
  (set -o pipefail; uncached in "$new/files/brain.db.zst" | pair_stream "$work/brain" | zstd -q -t) 2>"$work/zstd.err" ||
    fail "The brain's copy in the backup image is damaged: $(why "$work/zstd.err")"
  if [ -z "$head" ]; then
    (set -o pipefail; uncached in "$zst" | zstd -q -d -c | uncached out "$copy") 2>"$work/zstd.err" ||
      fail "Can't decompress $brain.zst into the backup image: $(why "$work/zstd.err")"
    read=$copy
  fi
else
  [ -f "$brain" ] || fail "No brain at $brain"
  # Its consistent copy without the brain's size written through the cache: VACUUM INTO wrote it
  # so, half a GB dirty at a time and all of it flushed at its end, and the core's commits waited
  # behind that writeback and the journal (2.5 s on Dec 9 07:28). The file streamed past the cache
  # and its WAL beside it, inside one read transaction (no checkpoint backfills past what the WAL
  # holds, nor restarts it, meanwhile: the two open as one brain, as the canary's clone does), then
  # the WAL folded into the copy.
  # A swap can't hold the brain at rest beside that transaction (Dec 14 03:45, one failed), and
  # waiting it out held deploys up to an hour (Dec 22). So it's open under brain-copy.lock, which a
  # swap waits for before it pauses a turn, and it ends within a block of a swap taking brain.lock.
  # That swap's own backup, the brain at rest and newer than this copy, is then taken as a deploy's
  # is: this script again, carrying on from the files it has copied.
  cat >"$work/copy.sh" <<'COPY'
. "$1"
export SWITCH_GIVE_WAY="$4"
set -o pipefail
uncached in "$2" | uncached out "$3" || { [ $? != 75 ] || touch "$3.gave-way"; exit 1; }
if [ -f "$2-wal" ]; then cp "$2-wal" "$3-wal" || exit 1; fi
touch "$3.ok"
COPY
  # A copy that isn't the live one is no swap's to wait for.
  pin=$work/copy.lock way=''
  [ "$brain" != "$S/brain.db" ] || pin=$S/brain-copy.lock way=$S/brain.lock
  while :; do
    rm -f "$copy" "$copy"-* "$copy".*
    lk - "$S/brain.lock" true
    began=$(date +%Y%m%d-%H%M%S)
    lk - "$pin" sqlite3 -readonly -bail -cmd ".timeout 10000" "$brain" >/dev/null 2>"$work/db.err" <<SQL || true
BEGIN;
SELECT count(*) FROM sqlite_schema;
.system sh '$(sq "$work/copy.sh")' '$(sq "$OSSH")' '$(sq "$brain")' '$(sq "$copy")' '$(sq "$way")' 2>>'$(sq "$work/db.err")'
COMMIT;
SQL
    [ -f "$copy.gave-way" ] || break
    say "$label: the brain's copy gave way to a swap"
    lk - "$S/brain.lock" true
    lk - "$S/swap-backup.lock" true
    swapped=$(ls -1 "$S/backups" | grep -E -- '-(rollback-from-)?[0-9a-f]{40}\.db\.zst$' | awk -v t="$began" '$0 >= t' | sort | tail -1)
    # None from a swap that failed before its backup: copied again.
    [ -n "$swapped" ] || continue
    rm -f "$copy" "$copy"-* "$copy".*
    sh "$0" "$label" "$S/backups/${swapped%.zst}"
    exit
  done
  [ -f "$copy.ok" ] || fail "Can't copy the brain: $(why "$work/db.err")"
  sqlite3 -bail "$copy" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null 2>"$work/db.err" ||
    fail "Can't fold the WAL into the brain's copy: $(why "$work/db.err")"
  rm -f "$copy-wal" "$copy-shm" "$copy.ok"
  read=$copy
  # Paced, at the level that keeps up on its share of a CPU, as the swap's backup is (ship.sh): at
  # -10 an 8 GB brain took 35 min of it, and the snapshot nearly the hour the next one waits.
  level=-10
  [ -z "${SWITCH_BACKUP_MIB:-}" ] || level=-1
  (set -o pipefail; uncached in "$copy" | zstd -q -T0 "$level" -c | uncached out "$new/files/brain.db.zst") 2>"$work/zstd.err" ||
    fail "Can't compress the brain: $(why "$work/zstd.err")"
fi
# Read as immutable: nothing (no -shm, no WAL) is written beside it.
[ -n "$head" ] || head=$(sqlite3 -readonly "file:$read?immutable=1" "SELECT coalesce(max(seq), 0) FROM events;") ||
  fail "Can't read the brain's copy"
rm -f "$copy" "$hold"

if [ -n "$pair" ]; then
  record=$(python3 "$(dirname "$OSSH")/connection-pair.py" publish "$pair" "$new/files" "$work/brain") ||
    fail "Wrong connection store for deploy brain"
fi

# What a restore checks itself against.
{
  echo "label $label"
  echo "release $(basename "$(readlink "$S/current" 2>/dev/null || echo none)")"
  echo "events $head"
  [ -z "$pair" ] || echo "connections $record"
  echo "blobs $(find "$new/files/blobs" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' ')"
  echo "extensions $(ls -1 "$new/files/extensions" 2>/dev/null | tr '\n' ' ')"
  echo "logins $(find "$new/files/logins" -type f 2>/dev/null | wc -l | tr -d ' ')"
  # Files and links as restored: node_modules' unpacked, the brain one file.
  plain=$(find "$new/files" \( -type f -o -type l \) ! -name '.node_modules.*' | wc -l)
  echo "files $((plain + $(awk '{ n += $1 } END { print n + 0 }' "$work/module-files")))"
} >"$new/manifest"
mv "$new" "$SNAP/$name"
# Counted as it was before this run, the new one's own files are added to it.
if [ "$OS" != Darwin ] && counted "$(ls -1A "$SNAP" | grep -vxF "$name" | LC_ALL=C sort | tr '\n' /)"; then
  printf '%s\n%s\n' $(($(sed -n 1p "$USEDF") + $(only "$SNAP/$name"))) "$(entries)" >"$USEDF"
fi
# On Linux, the snapshot into the encrypted repository too, as it is, tagged with its name; the
# repository keeps what prune keeps. It goes in from inside itself (its files at the top), against
# the repository's newest snapshot as its parent, ctime aside: a file the snapshot hard-links from
# the last (its inode the same; only its link count, so its ctime, moved) is taken from the parent
# unread, and only what changed is read. Under its own name each time it had no parent, and restic
# read the whole snapshot (21 GB, past the 7 GB of memory) through the file cache every run, which
# pushed the live brain out of it: the core's next reads waited on the disk (Dec 9 00:30).
step upload
if [ "$OS" != Darwin ]; then
  parent=$(RESTIC_PASSWORD_FILE=$PASSFILE restic -r "$REPO" snapshots --host switch --json 2>/dev/null |
    python3 -c 'import json, sys
s = json.load(sys.stdin) or []
print(max(s, key=lambda x: x["time"])["id"] if s else "")' 2>/dev/null) || parent=''
  (cd "$SNAP/$name" && RESTIC_PASSWORD_FILE=$PASSFILE restic -r "$REPO" backup -q --host switch --tag "$name" \
    --ignore-ctime ${parent:+--parent "$parent"} -- .) >/dev/null 2>"$work/restic.err" ||
    fail "Can't put the snapshot in $REPO: $(why "$work/restic.err")"
fi
step measure-after
date +%s >"$S/backup-last"
prune
step repository
# Short of room: less than two fifths of the cap and the live brain once more, since the next run
# writes a whole copy of it beside the snapshots before it drops anything. With the fifths alone the
# repository kept what the folder had dropped until 26 GB were left, and the next nightly's copy,
# with a deploy beside it, took the disk to 14 GB (Dec 29).
repo_short() { [ "$(host_free)" -lt $((CAP * 2 / 5 + $(size "$S/brain.db") / 1024)) ]; }
# A pull's view (above) links every pack: what a prune drops gives no room back until the pull ends,
# and what it rewrites takes more. One over a day old is a killed pull's.
pulling() { [ -n "$(find "$DEST" -maxdepth 1 -name '.pull-*' -mmin -1440 2>/dev/null)" ]; }
if [ "$OS" != Darwin ]; then
  # The repository forgets what the folder dropped, and gives back its room weekly, or once the disk
  # is short of it. A killed run's lock is cleared first (unlock takes only stale ones; backup.lock
  # keeps any other run off): one left on Dec 8 failed every forget, silently, and the repository
  # kept 16 dropped snapshots (12 GB) until the disk was too full for the next backup (Dec 10).
  export RESTIC_PASSWORD_FILE=$PASSFILE
  restic -r "$REPO" unlock -q </dev/null >/dev/null 2>&1 || true
  gone=$(restic -r "$REPO" snapshots --json </dev/null 2>/dev/null |
    python3 -c 'import json, sys
for s in json.load(sys.stdin): print(s["short_id"], (s.get("tags") or [""])[0])' | while read -r id tag; do
    [ -d "$SNAP/$tag" ] || echo "$id"
  done)
  if [ -n "$gone" ]; then
    # shellcheck disable=SC2086
    restic -r "$REPO" forget -q $gone </dev/null >/dev/null 2>"$work/restic.err" ||
      say "the repository couldn't forget what the folder dropped: $(why "$work/restic.err")"
  fi
  if [ "$(date +%u)" = 7 ] || { repo_short && ! pulling; }; then
    restic -r "$REPO" prune -q </dev/null >/dev/null 2>"$work/restic.err" ||
      say "the repository's prune failed: $(why "$work/restic.err")"
  fi
  unset RESTIC_PASSWORD_FILE
fi
step_end
say "$label: $name in $(($(date +%s) - t0)) s, $packed node_modules packed; image $(gb "$(used)") used of its $(gb "$CAP")"
room=$((CAP - $(used)))
done_
# The disk under the image: too little left for the room the image keeps (a fifth of its cap) is a
# failure, for the agent to make room (snapshots aren't dropped for it); less than it would take to
# fill the image, a line in the log.
free=$(host_free)
if [ "$free" -lt $((CAP / 5)) ]; then
  fail "The backup disk is nearly full: $(gb "$free") free on it, the backup image needs up to $(gb "$room") more (cap $(gb "$CAP")): free space on it or lower backupsSize"
elif [ "$free" -lt "$room" ]; then
  say "the backup disk has $(gb "$free") free, less than the $(gb "$room") the image may still grow"
fi
# The second copy, once there is one, pulls within two days.
if [ -f "$S/backup-pulled" ]; then
  age=$((($(date +%s) - $(cat "$S/backup-pulled")) / 3600))
  [ "$age" -lt 48 ] || fail "The second copy of the backups hasn't pulled in $age hours"
fi
# Each machine's own stores (scripts/host-backup.sh, into hosts/<machine>) come in within two days.
for pushed in "$S"/hosts/*/.pushed; do
  [ -f "$pushed" ] || continue
  age=$((($(date +%s) - $(cat "$pushed")) / 3600))
  [ "$age" -lt 48 ] || fail "$(basename "$(dirname "$pushed")")'s own stores haven't reached the core in $age hours (host-backup.sh)"
done
