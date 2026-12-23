#!/bin/sh
# The loop on the core's machine (CONCEPTS: Loop), run by scripts/deploy.sh in ~/.switch/src at <sha>:
# checks, compile, sign, canary, running turns let finish or paused once the pressure builds, swap,
# then a watch that rolls back.
# Apart from Switchboard: its own folder (~/.switch), port (4871), units (ax.switch.*; on Linux,
# switch-*.service) and logs (~/Library/Logs/switch; on Linux, ~/.local/state/switch/logs).
# It runs where the core runs, a Mac or Linux, and needs no other machine: every host's build is
# compiled here (a Mac's too, by Bun), and a Mac's bundle signed and notarized here by rcodesign
# (scripts/sign.sh), with the Developer ID kept in ~/.switch/keychain/signing. Only the desktop app
# needs a Mac to compile it: GitHub's hosted ones do (scripts/hosted-app.sh), and its lane signs and
# publishes what comes back here.
#   ship.sh <sha>                    the loop; the release's own copy keeps watching after it
#   ship.sh watch <sha> <prev>       N minutes of health after a swap, then it's proven
#   ship.sh rollback <sha> <prev>    puts <prev> back if <sha> is still live
#   ship.sh swap <sha> <label> [pause]  under brain.lock: what holds the brain waited out, then turns
#                                    paused, core stopped, brain held at rest, <sha> live while it's
#                                    backed up (compressed, never a clone) under swap-backup.lock
#   ship.sh settle                   under landings.lock: the landings the live release has dropped
#   ship.sh compress                 deploy backups compressed, under tidy.lock
#   ship.sh tidy                     after a deploy: backups compacted, old ones and old releases gone
#   ship.sh app <sha>                the desktop app (apps/desktop), in its own lane
#   ship.sh bundle <dir>             <dir>/switch and provider-runtime as "Switch Host.app", signed
#   ship.sh present                  where the brain is: what says the person is using Switch now
#   ship.sh hold <sha> [out]         holds <sha> while they are, then says why it went (hold.json)
#   ship.sh landed <sha> <prev> [shipped]  the landing's times into the brain (deploy.landed), once
#                                    its hosts are back: what measures.ts reads for regressions
# The brain has one writer: the core. Migrate (ax.switch.migrate) and the swap take brain.lock.
set -eu
# A rehearsal on a copy (a folder, port and unit of its own) sets SWITCH_SHIP_DIR, _PORT and _UNIT.
S=${SWITCH_SHIP_DIR:-$HOME/.switch}
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
. "$(dirname "$SELF")/os.sh"
HOST_APP="/Applications/Switch Host.app"
CORE=ax.switch.core
UNIT=${SWITCH_SHIP_UNIT:-switch-core.service}
DOMAIN=gui/$(id -u)
[ "$OS" = Darwin ] || export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
PORT=${SWITCH_SHIP_PORT:-4871}
WATCH_MIN=${SWITCH_WATCH_MIN:-5}
# Running turns hold a swap off while the pressure builds: each landing that isn't live yet adds a
# point a minute (one waits at most 10 min, two about 5, five about 2). At PRESSURE the turns are
# paused for the update, and the new core carries them on. Landings are ~/.switch/landings, one
# "<time> <sha>" a line, which scripts/deploy.sh adds as each reaches the server.
PRESSURE=${SWITCH_PRESSURE:-10}
# A canary that takes longer than this to serve, and twice the canaries before it, is slow.
CANARY_SLOW=${SWITCH_CANARY_SLOW:-15}
# Who this install is lives in ~/.switch/deploy.json, never here (DEPLOY.md lists its keys).
# The host bundle's id: the old client's host id keeps its macOS permissions (PERMISSIONS.md).
# A public release (apps/desktop/scripts/release.sh) names its own: SWITCH_HOST_ID.
BUNDLE_ID=${SWITCH_HOST_ID:-$(conf hostId)}
APP_ID=$(conf appId)
TAILSCALE=$(tailscale_cli)
# The repository on GitHub, as gh takes it: owner/repo.
GH_REPO=$(conf repo)
GH_REPO=${GH_REPO#https://github.com/}
export GH_REPO=${GH_REPO%.git}
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
mkdir -p "$S/releases" "$S/backups" "$LOGS"

say() {
  echo "[ship $(date +%H:%M:%S)] $*"
  case "$*" in *FAILED* | "rolled back"*) failed "$*" ;; esac
}
# A deploy's failure is a record, as every part's (packages/core/src/errors.ts): its line, and the
# ship log's last lines for its stack, through the live core. Never what fails the deploy.
failed() {
  [ -n "${SWITCH_SHIP_DIR:-}" ] && return 0
  [ -x "$S/current/switch" ] || return 0
  SWITCH_URL="http://127.0.0.1:$PORT" timeout 20 "$S/current/switch" error deploy "$1" "$LOGS/ship.log" >/dev/null 2>&1 &
}
# The live core has the machine first: its job is Interactive, and the rest of a deploy gives way
# (behind, in os.sh). The build and signing at utility QoS: below the core, yet on every core, since
# at background (efficiency cores, throttled I/O) a build took 2-10 min instead of 30-60 s and each
# landing was overtaken before its canary, so none went live. Notarization (mostly a wait on Apple)
# and the lanes after a deploy at background. Not the canary: it's timed, and throttled behind a copy
# it missed its 30 s and failed a good release. Children inherit either. A whole file is streamed
# past the file cache (uncached, in os.sh) wherever one of brain size is read or written.
now() { perl -MTime::HiRes=time -e 'printf "%.1f", time'; }
since() { perl -e "printf '%.1f', $(now) - $1"; }
# A time from now() in epoch ms.
ms() { perl -e "printf '%.0f', $1 * 1000"; }

# Waits up to <secs> for what holds the lock ~/.switch/<file>, and says so past a second.
cleared() {
  tq=$(now)
  lk "$1" "$S/$2" true 2>/dev/null || return 1
  waited=$(since "$tq")
  [ "${waited%.*}" -lt 1 ] || say "waited $waited s for $3"
}

# The core's unit. The gateway key comes from the login profile into the plist (0600), never a log.
# On Linux, a systemd user unit (this user lingers, so it runs with no one logged in); its key, from
# ~/.switch/core.env (0600, AI_GATEWAY_API_KEY=…) when it's kept there.
core_unit() {
  if [ "$OS" != Darwin ]; then
    mkdir -p "$HOME/.config/systemd/user" "$LOGS"
    cat > "$HOME/.config/systemd/user/$UNIT" <<UNIT
[Unit]
Description=Switch: the core
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$S/current/switch
Environment=PATH=$PATH
EnvironmentFile=-$S/core.env
LimitNOFILE=16384
Restart=always
RestartSec=1
TimeoutStopSec=30
KillMode=mixed
StandardOutput=append:$LOGS/core.log
StandardError=append:$LOGS/core.log

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable "$UNIT" >/dev/null 2>&1
    return 0
  fi
  key=$(zsh -lc 'printf %s "${AI_GATEWAY_API_KEY:-}"')
  plist=$HOME/Library/LaunchAgents/$CORE.plist
  umask 077
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$CORE</string>
<key>ProgramArguments</key><array><string>$HOST_APP/Contents/MacOS/switch</string></array>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>$PATH</string>
<key>AI_GATEWAY_API_KEY</key><string>$key</string>
</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>16384</integer></dict>
<key>ExitTimeOut</key><integer>30</integer>
<key>StandardOutPath</key><string>$LOGS/core.log</string>
<key>StandardErrorPath</key><string>$LOGS/core.log</string>
</dict></plist>
PLIST
  umask 022
}

# Until launchd has let it go: past ExitTimeOut (30 s) it's killed. A start while it's still going
# finds the job loaded, starts nothing, and leaves no core once it's gone.
stop_core() {
  if [ "$OS" != Darwin ]; then
    systemctl --user stop "$UNIT" 2>/dev/null || true
    return 0
  fi
  launchctl bootout "$DOMAIN/$CORE" 2>/dev/null || true
  for _ in $(seq 160); do
    launchctl print "$DOMAIN/$CORE" >/dev/null 2>&1 || return 0
    sleep 0.25
  done
}

# launchd sometimes refuses a bootstrap right after a bootout ("5: Input/output error"); a core
# that isn't running after a start is tried again rather than left down.
start_core() {
  if [ "$OS" != Darwin ]; then
    for _ in 1 2 3; do
      systemctl --user start "$UNIT" 2>/dev/null || true
      sleep 1
      [ -n "$(core_pid)" ] && return 0
      sleep 2
    done
    say "core didn't start"
    return 1
  fi
  launchctl enable "$DOMAIN/$CORE"
  for _ in 1 2 3 4 5; do
    launchctl bootstrap "$DOMAIN" "$HOME/Library/LaunchAgents/$CORE.plist" 2>/dev/null || true
    sleep 1
    [ -n "$(core_pid)" ] && return 0
    launchctl bootout "$DOMAIN/$CORE" 2>/dev/null || true
    sleep 2
  done
  say "core didn't start"
  return 1
}

core_pid() {
  if [ "$OS" != Darwin ]; then
    pid=$(systemctl --user show -p MainPID --value "$UNIT" 2>/dev/null || echo 0)
    [ "${pid:-0}" = 0 ] || echo "$pid"
    return 0
  fi
  launchctl print "$DOMAIN/$CORE" 2>/dev/null | sed -n 's/^[[:space:]]*pid = //p'
}

# A release's core binary: in its signed bundle on a Mac, else beside its provider runtime.
core_bin() {
  if [ "$OS" = Darwin ]; then echo "$1/Switch Host.app/Contents/MacOS/switch"; else echo "$1/switch"; fi
}
# The core's unit file, whichever this machine has.
unit_file() {
  if [ "$OS" = Darwin ]; then echo "$HOME/Library/LaunchAgents/$CORE.plist"; else echo "$HOME/.config/systemd/user/$UNIT"; fi
}

# Healthy within `tries` seconds.
healthy() {
  url=$1 tries=$2
  shift 2
  for _ in $(seq $((tries * 5))); do
    if bun "$S/current/health.ts" "$url" "$@" >/dev/null 2>&1; then return 0; fi
    sleep 0.2
  done
  bun "$S/current/health.ts" "$url" "$@"
}

# Points `current` at a release in one rename, so a reader never finds it missing: GNU `ln -sfn`
# unlinks the old link before it makes the new one.
point_current() {
  ln -sfn "$1" "$S/current.new" || return 1
  if [ "$OS" = Darwin ]; then mv -fh "$S/current.new" "$S/current"; else mv -fT "$S/current.new" "$S/current"; fi
}

# Puts a release's host bundle live. Only with the core stopped: a process whose signed code
# changes under it is killed.
install_bundle() {
  if [ "$OS" != Darwin ]; then
    [ -x "$S/releases/$1/switch" ] || { say "FAILED: no core binary in $S/releases/$1"; return 1; }
    point_current "$S/releases/$1"
    return 0
  fi
  rm -rf "$HOST_APP.new"
  ditto "$S/releases/$1/Switch Host.app" "$HOST_APP.new"
  rm -rf "$HOST_APP"
  mv "$HOST_APP.new" "$HOST_APP"
  point_current "$S/releases/$1"
}

# This deploy's backups (the swap's and a rollback's), newest first by the time in their name (not
# mtime, which compacting changes). Others in the folder, a
# migration's say, are theirs to keep.
deploy_backups() {
  ls -1 "$S/backups" 2>/dev/null | sort -r | grep -E -- '-([0-9a-f]{40}|rollback-from-[0-9a-f]{40})\.db(\.zst)?$' || true
}

# Every deploy backup compressed: the swap writes its own as a .zst, so what's left whole is one an
# older release made, a clone holding every page the brain changed after it.
# A backup is the brain at rest, checkpointed, so it's compressed as it is, straight from the file:
# no compacted copy beside it, and only its .zst is written. The .zst is tested before the whole
# one goes. Both pass the file cache by (uncached): the live core runs beside it.
compress() {
  # What a run cut short left (a compacted copy, a .zst half written).
  rm -f "$S/backups"/.*.vacuum "$S/backups"/.*.vacuum-journal "$S/backups"/.*.zst.part
  deploy_backups | grep '\.db$' | while read -r b; do
    src=$S/backups/$b part=$S/backups/.$b.zst.part
    # An empty one is no backup (a failed read made it): never compressed over the copy's .zst.
    [ -s "$src" ] || { rm -f "$src" "$src-shm" "$src-wal"; continue; }
    # A WAL someone left beside it folded in first, so the file alone is the whole backup.
    if [ -s "$src-wal" ]; then
      sqlite3 -cmd ".timeout 10000" "$src" "PRAGMA wal_checkpoint(TRUNCATE);" >/dev/null || continue
    fi
    # Its head (the last event's seq) beside it, <b>.head: backup.sh's manifest takes it from there,
    # never decompressing the brain to read it.
    sqlite3 -readonly "file:$src?immutable=1" "SELECT coalesce(max(seq), 0) FROM events;" >"$src.head" 2>/dev/null ||
      rm -f "$src.head"
    if (
      set -o pipefail
      uncached in "$src" | zstd -q -T1 -10 -c | uncached out "$part" && uncached in "$part" | zstd -q -t
    ) && mv "$part" "$src.zst"; then
      rm -f "$src" "$src-shm" "$src-wal"
    fi
    rm -f "$part"
  done
}

# After a deploy: any backup still whole compressed; then the last 2 backups kept (each is about
# 500 MB, and a rollback needs only the newest), the last 3 releases (and the live one and the previous, which a rollback
# needs).
tidy() {
  tidy_backups
  tidy_releases
}

tidy_backups() {
  compress
  kept=0
  deploy_backups | while read -r b; do
    keep=''
    [ "$kept" -lt 2 ] && keep=1
    kept=$((kept + 1))
    [ -n "$keep" ] || rm -rf "$S/backups/${b%.zst}.connections"
    [ -n "$keep" ] || rm -f "$S/backups/$b" "$S/backups/$b-shm" "$S/backups/$b-wal" "$S/backups/${b%.zst}.head"
  done
}

tidy_releases() {
  live=$(live)
  prev=$(cat "$S/previous" 2>/dev/null || true)
  ls -1t "$S/releases" | tail -n +4 | while read -r r; do
    [ "$r" = "$live" ] || [ "$r" = "$prev" ] || rm -rf "$S/releases/$r"
  done
  # The hosts' packed builds (about 100 MB a target) of a release that has been live, kept only for
  # the live one and the previous, which a rollback puts back; one never live may still be shipping.
  ls -1 "$S/releases" | while read -r r; do
    [ "$r" = "$live" ] || [ "$r" = "$prev" ] || [ ! -f "$S/releases/$r/stores-before" ] ||
      rm -f "$S/releases/$r"/host-*.zip "$S/releases/$r"/host-*.tar.gz "$S/releases/$r"/host-*.tar.gz.sha256
  done
}

# The schema of every store the core keeps (the brain, the vault, the rest), one line each. A
# store that can't be read says so, which no build's record matches.
stores() {
  for db in "$S"/*.db "$S"/secrets/*.db; do
    [ -f "$db" ] || continue
    echo "${db#"$S"/} $(sqlite3 -readonly "$db" 'PRAGMA schema_version;' 2>/dev/null || echo unreadable)"
  done
}

# Live is <to>: core stopped, brain checkpointed, bundle swapped, and <to> started on it while the
# brain as it was at the stop is backed up beside it (swap_backup).
# What the stores were before <to> first ran is kept with it: a rollback from <to> is safe only
# while they still are, since an older build may not read what <to> made of them. A deploy's swap
# (`pause`) first pauses the turns still running, which the new core carries on. The hosts on other
# machines that fetched <to> ahead swap it in in the same pause; any other takes it as it links to
# the new core, before it says anything to it (packages/core/src/release.ts).
swap() {
  to=$1 label=$2
  paused=0
  if [ "${3:-}" = pause ]; then
    paused=$(curl -sf -m 60 -X POST "http://127.0.0.1:$PORT/pause" || true)
    case $paused in
      '' | *[!0-9]*) say "$to swapping in; the live core can't pause turns"; paused=0 ;;
      *) say "$to swapping in; $paused turns paused" ;;
    esac
  fi
  # The hosts holding <to> already swap it in now, in the same stop; how many there are is how many
  # the new core waits to link again.
  hosts=$(curl -sf -m 10 -X POST "http://127.0.0.1:$PORT/hosts/next?release=$to&now=1" || true)
  case $hosts in '' | *[!0-9]*) hosts=0 ;; esac
  ts=$(now)
  # Nothing slow here while the core is stopped: a VACUUM of the brain in this gap held the core down
  # 434 s on Dec 10 (8.3 GB to 6.0 GB), every client refused meanwhile. SQLite reuses free pages.
  stop_core
  # Whatever fails from here, a core is serving when the swap ends: <to>'s if it got that far,
  # else the one it replaced. The ship's health check then rolls back one that doesn't serve.
  trap '[ -n "$(core_pid)" ] || start_core' EXIT
  stores > "$S/releases/$to/stores-before"
  steps="stopped $(since "$ts") s"
  json="\"stopped\": $(since "$ts")"
  if [ -f "$S/brain.db" ]; then
    release_brain
    # Waits out another process's moment on the brain; without it, a busy checkpoint is silent
    # and the backup below misses what was still in the WAL. Its row is busy|log|checkpointed:
    # every frame in the main file leaves a reader nothing in the WAL to read.
    tc=$(now)
    ck=$(sqlite3 -cmd ".timeout 10000" "$S/brain.db" "PRAGMA wal_checkpoint(TRUNCATE);" || true)
    b=$S/backups/$(date +%Y%m%d-%H%M%S)-$label.db
    if [ "$OS" = Linux ]; then
      # Only the small service, while the writer is still stopped. No live-key copy.
      # Reap incomplete pairs under brain.lock, never in the concurrent tidy.
      for pair in "$S/backups/"????????-??????-*.db.connections; do
        [ ! -d "$pair" ] || [ -f "${pair%.connections}.zst" ] || rm -rf "$pair"
      done
      [ "${ck%%|*}" = 0 ] && [ ! -s "$S/brain.db-wal" ] &&
        python3 "$(dirname "$SELF")/connection-pair.py" capture "$S" "$b.connections" ||
        { say "FAILED: can't pair the checkpoint and connection store"; exit 1; }
    fi
    sqlite3 -readonly "file:$S/brain.db?immutable=1" "SELECT coalesce(max(seq), 0) FROM events;" >"$b.head" 2>/dev/null ||
      rm -f "$b.head"
    steps="$steps, checkpointed $(since "$tc") s"
    json="$json, \"checkpointed\": $(since "$tc")"
    tb=$(now)
    if [ "${ck%%|*}" = 0 ] && [ "$(echo "$ck" | cut -d'|' -f2)" = "$(echo "$ck" | cut -d'|' -f3)" ] && hold_brain "$b"; then
      steps="$steps, held for its backup $(since "$tb") s"
      json="$json, \"held\": $(since "$tb")"
    else
      # No hold (a checkpoint that couldn't finish): the backup is made here, with no core on it.
      say "the brain couldn't be held at rest ($ck): backing it up before $to starts"
      backup_brain "$b" || { rm -f "$b.head"; say "FAILED: the brain's backup before $to"; exit 1; }
      steps="$steps, backed up $(since "$tb") s"
      json="$json, \"backedUp\": $(since "$tb")"
    fi
    # Never on rollback. A one-shot request is bound to a tested snapshot.
    if [ "$OS" = Linux ] && [ "${3:-}" = pause ] && [ -f "$S/seal-connections" ]; then
      systemd-run --user --quiet --wait --pipe -p RestrictAddressFamilies=AF_UNIX \
        --setenv=PATH="$PATH" --setenv=SWITCH_KEYCHAIN="${SWITCH_KEYCHAIN:-switch-connections}" \
        flock -n "$S/brain.db-core.lock" sh "$S/src/scripts/seal-swap.sh" "$S" "$b.connections" "$to" ||
        { say "FAILED: connection conversion refused or incomplete"; exit 1; }
    fi
  fi
  tp=$(now)
  install_bundle "$to"
  # The brain brought up to this build (schema, indexes, projections) before the core starts, so it
  # serves at once.
  if [ "$OS" = Darwin ]; then live_bin="$HOST_APP/Contents/MacOS/switch"; else live_bin=$S/current/switch; fi
  "$live_bin" prepare >>"$LOGS/core.log" 2>&1 || say "$to: prepare failed; the core prepares as it starts"
  steps="$steps, installed and prepared $(since "$tp") s"
  json="$json, \"prepared\": $(since "$tp")"
  tu=$(now)
  start_core
  json="$json, \"started\": $(since "$tu")"
  say "$to down: $steps, started $(since "$tu") s"
  # Down until it serves: the landing's record (`landed`, once its hosts are back) says so.
  for _ in $(seq 300); do
    bun "$S/current/health.ts" "http://127.0.0.1:$PORT" >/dev/null 2>&1 && break
    sleep 0.2
  done
  tv=$(now)
  json="$json, \"served\": $(since "$tu")"
  printf '{"machine": "%s", "stoppedAt": %s, "servedAt": %s, "paused": %s, "hosts": %s, "steps": {%s}}\n' \
    "$(hostname -s)" "$(ms "$ts")" "$(ms "$tv")" "$paused" "$hosts" "$json" >"$S/releases/$to/landed.json"
}

# Stops a sqlite3 left reading the brain, once the core is stopped. A read held open pins the WAL at
# its snapshot: no checkpoint gets past it, so the WAL grows while the core runs and every swap meanwhile
# waited its checkpoint out (10 s) and backed the brain up with no core serving (70 s). On Dec 12 an
# ad-hoc query over ssh ran 51 min and took 3 deploys' downtime from 14 s to 100 s. Not the last
# swap's backup (under its lock, its parent) nor a reader of a minute or less.
release_brain() {
  for p in $(lsof -t "$S/brain.db" "$S/brain.db-wal" 2>/dev/null | sort -u); do
    [ "$(ps -o comm= -p "$p" 2>/dev/null)" = sqlite3 ] || continue
    case $(ps -o comm= -p "$(ps -o ppid= -p "$p" | tr -d ' ')" 2>/dev/null) in flock | lockf) continue ;; esac
    up=$(ps -o etime= -p "$p" | tr -d ' ' | awk -F'[-:]' '{ s = 0; for (i = 1; i <= NF; i++) s = s * (NF == 4 && i == 2 ? 24 : 60) + $i; print s }')
    [ "${up:-0}" -gt 60 ] || continue
    say "stopping a sqlite3 that held the brain open ${up} s: $(ps -o args= -p "$p")"
    kill "$p" 2>/dev/null || true
  done
}

# The brain at rest, compressed to <b>.zst, streamed from the file past the cache. Never an APFS
# clone: the first write into a file while a clone of it is alive copies its whole extent map,
# holding every read and write of the file meanwhile (2-3 s for a brain rewritten in place for
# months).
backup_brain() {
  b=$1
  level=-6
  # Keep a capped compressor ahead of the paced reader so the held WAL
  # can close well within the next swap's lock timeout.
  [ -z "${SWITCH_BACKUP_MIB:-}" ] || level=-1
  (set -o pipefail; uncached in "$S/brain.db" | zstd -q -T1 "$level" -c |
    pair_stream "$b.connections/brain" | uncached out "$b.zst.part") && mv "$b.zst.part" "$b.zst" ||
    { rm -f "$b.zst.part"; return 1; }
}

# Holds the brain as the stop left it, checkpointed, for its backup while the next core runs: a
# read transaction begun on a WAL with nothing in it reads the main file alone, and SQLite then
# lets no checkpoint write a page into that file until it ends, so the new core's writes (its
# prepare's too) stay in the WAL while the file is compressed. A 5 GB brain took 35-41 s to
# compress on a small server, all of it with no core serving. Returns once the transaction is
# open, the backup going on in a job of its own (holding swap-backup.lock), or fails with none.
hold_brain() {
  b=$1 ready=$1.held
  rm -f "$ready"
  detach "$SELF" swap-backup "$b"
  for _ in $(seq 100); do
    [ -f "$ready" ] && { rm -f "$ready"; return 0; }
    sleep 0.1
  done
  # Not held within 10 s: the job is stopped before any core opens the brain.
  pkill -f "ship.sh swap-backup $b" 2>/dev/null || true
  lk 30 "$S/swap-backup.lock" true || true
  rm -f "$ready" "$b.zst.part"
  return 1
}

# The job hold_brain starts: the read transaction, the backup inside it, then the transaction's end.
# A connection that writes nothing, not read-only: one that's read-only can't open a WAL its last
# writer took away. The lock is free by now, but for the instant one who waited on it has it.
swap_backup() {
  b=$1
  t0=$(now)
  lk 5 "$S/swap-backup.lock" sqlite3 -bail -cmd ".timeout 10000" "$S/brain.db" >/dev/null <<SQL
BEGIN;
SELECT count(*) FROM sqlite_schema;
.system touch '$b.held'
.system sh '$SELF' backup-brain-low '$b'
COMMIT;
SQL
  if [ -f "$b.zst" ]; then
    say "the swap's backup $(basename "$b").zst made beside the live core in $(since "$t0") s"
  else
    say "FAILED: the swap's backup $(basename "$b").zst"
  fi
}

# Turns running, and those starting: a message of the user's the core hasn't read yet (its turn
# starts before the read lands), in the last few minutes so one it never read can't hold a deploy.
running_turns() {
  sqlite3 -readonly "$S/brain.db" "SELECT (SELECT count(*) FROM threads WHERE status = 'running')
    + (SELECT count(*) FROM messages WHERE source != 'agent' AND title IS NULL
       AND time > (strftime('%s', 'now') - 300) * 1000);" 2>/dev/null || echo 0
}

# Minutes each landing the live release doesn't have yet has waited, summed: the pressure. A
# landing's first record counts.
pressure() {
  live=$(live)
  at=$(date +%s)
  sort -k2,2 -k1,1n "$S/landings" 2>/dev/null | awk '!seen[$2]++' | while read -r landed landing; do
    if ! git -C "$S/src" merge-base --is-ancestor "$landing" "$live" 2>/dev/null; then
      echo $(((at - landed) / 60))
    fi
  done | awk '{ p += $1 } END { print p + 0 }'
}

# The landings the live release has, and any the deploy's clone doesn't know, dropped.
settle() {
  live=$(live)
  [ -f "$S/landings" ] || return 0
  while read -r landed landing; do
    git -C "$S/src" cat-file -e "$landing^{commit}" 2>/dev/null || continue
    git -C "$S/src" merge-base --is-ancestor "$landing" "$live" 2>/dev/null || echo "$landed $landing"
  done < "$S/landings" > "$S/landings.new"
  mv "$S/landings.new" "$S/landings"
}

# The swap restarts the core, which cuts off every turn: it waits for them to end while the pressure
# builds, then the swap pauses them. This release ships in that pause, whatever landed since: a
# release in flight is never given up for a newer landing (each would be given up in turn while
# landings came faster than a ship, and none went live); the newest ships right after it.
wait_for_turns() {
  sha=$1
  # A landing deploy.sh didn't record (shipped by hand): it counts from now.
  grep -qs " $sha\$" "$S/landings" || lk - "$S/landings.lock" sh -c "echo \"\$(date +%s) $sha\" >> '$S/landings'"
  said=''
  while [ "$(running_turns)" -gt 0 ]; do
    p=$(pressure)
    if [ "$p" -ge "$PRESSURE" ]; then
      say "pressure $p/$PRESSURE: pausing $(running_turns) turns"
      return 0
    fi
    [ "$said" = "$p" ] || { say "waiting for $(running_turns) turns, pressure $p/$PRESSURE"; said=$p; }
    sleep 5
  done
}

# A swap restarts the core, which drops the person's link and cuts their turns for ~10 s: after the
# canary it holds for a gap between their turns (between_turns): none of their space turns running,
# and nothing they wrote in the last HOLD_GAP_S, so a reply isn't cut off as it starts. It never
# waits for them to go quiet: that held a release for as long as they chatted (Dec 8: 0f27e9ad from
# 14:35, its "they wrote N min ago" starting over with each message). HOLD_MAX_MIN after the hold
# began it goes anyway, and wait_for_turns pauses what runs. Urgent goes at once: a commit since the
# live release with "[urgent]" in its subject or a "Deploy: urgent" trailer, ~/.switch/ship-now, or
# SWITCH_URGENT=1. Landings while it holds wait for the next ship, which follows this one at once.
# Why it held and why it went, in the release's hold.json, go in its deploy.landed record.
QUIET_MIN=${SWITCH_QUIET_MIN:-15}
SESSION_MIN=${SWITCH_SESSION_MIN:-120}
HERE_MIN=${SWITCH_HERE_MIN:-5}
HOLD_MAX_S=${SWITCH_HOLD_MAX_S:-$((${SWITCH_HOLD_MAX_MIN:-15} * 60))}
HOLD_GAP_S=${SWITCH_HOLD_GAP_S:-45}
HOLD_POLL=${SWITCH_HOLD_POLL:-5}
# Who writes as the person: the desktop app, the iPhone, and the name the old clients used.
PERSON_SOURCES="'desktop', 'iphone', 'user'"

# Run where the brain is: what says the person is using Switch now, or nothing. The same rule is the
# core's `present` page (system.ts presence), which holds the desktop app's updates.
present() {
  [ -f "$S/brain.db" ] || return 0
  sqlite3 -readonly -cmd ".timeout 5000" "$S/brain.db" "
    WITH now(ms) AS (SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    last(ms) AS (SELECT coalesce(max(time), 0) FROM messages WHERE source IN ($PERSON_SOURCES)
      AND time > (SELECT ms FROM now) - $SESSION_MIN * 60000),
    macs AS (SELECT json_extract(payload, '\$.machine') AS machine,
        json_extract(payload, '\$.active') AS active, json_extract(payload, '\$.locked') AS locked,
        json_extract(payload, '\$.app') AS app, time, source
      FROM events WHERE seq IN (SELECT max(seq) FROM events
        WHERE type = 'macos.attention' AND time > (SELECT ms FROM now) - 86400000
        GROUP BY json_extract(payload, '\$.machine'))),
    here AS (SELECT machine || coalesce(', ' || app || ' in front', '') AS what FROM macs
      WHERE NOT locked AND (active OR time > (SELECT ms FROM now) - $HERE_MIN * 60000 + 120000)
        AND (time > (SELECT ms FROM now) - 900000 OR EXISTS (SELECT 1 FROM events b
          WHERE b.type = 'macos.heartbeat' AND b.time > (SELECT ms FROM now) - 900000
            AND b.source = macs.source))
        AND NOT coalesce((SELECT r.type = 'extension.down'
            AND json_extract(r.payload, '\$.reason') = 'host gone' FROM events r
          WHERE r.type IN ('extension.up', 'extension.down') AND r.time > (SELECT ms FROM now) - 900000
            AND json_extract(r.payload, '\$.machine') = macs.machine
          ORDER BY r.seq DESC LIMIT 1), 0)),
    turns AS (SELECT group_concat(substr(thread, 7), ', ') AS spaces FROM threads
      WHERE status = 'running' AND thread GLOB 'space:*')
    SELECT CASE
      WHEN (SELECT ms FROM last) > (SELECT ms FROM now) - $QUIET_MIN * 60000
        THEN 'they wrote ' || (((SELECT ms FROM now) - (SELECT ms FROM last)) / 60000) || ' min ago'
      WHEN (SELECT ms FROM last) = 0 THEN ''
      WHEN (SELECT spaces FROM turns) IS NOT NULL
        THEN 'their turn in ' || (SELECT spaces FROM turns) || ' is running'
      WHEN EXISTS (SELECT 1 FROM here)
        THEN 'they''re at ' || (SELECT what FROM here LIMIT 1) || ', and wrote '
          || (((SELECT ms FROM now) - (SELECT ms FROM last)) / 60000) || ' min ago'
      ELSE '' END;" 2>/dev/null || true
}

# What keeps their turns from a gap a swap fits in, or nothing: a turn of theirs in a space running,
# or words of theirs in the last HOLD_GAP_S (its turn is about to start).
between_turns() {
  [ -f "$S/brain.db" ] || return 0
  sqlite3 -readonly -cmd ".timeout 5000" "$S/brain.db" "
    WITH now(ms) AS (SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000),
    last(ms) AS (SELECT coalesce(max(time), 0) FROM messages WHERE source IN ($PERSON_SOURCES)),
    turns AS (SELECT group_concat(substr(thread, 7), ', ') AS spaces FROM threads
      WHERE status = 'running' AND thread GLOB 'space:*')
    SELECT CASE
      WHEN (SELECT spaces FROM turns) IS NOT NULL
        THEN 'their turn in ' || (SELECT spaces FROM turns) || ' is running'
      WHEN (SELECT ms FROM last) > (SELECT ms FROM now) - $HOLD_GAP_S * 1000
        THEN 'they just wrote'
      ELSE '' END;" 2>/dev/null || true
}

# Why <sha> goes at once, if it does.
urgent() {
  if [ -n "${SWITCH_URGENT:-}" ]; then echo "SWITCH_URGENT"; return 0; fi
  if [ -f "$S/ship-now" ]; then echo "ship-now"; return 0; fi
  live=$(live)
  git -C "$S/src" cat-file -e "$live^{commit}" 2>/dev/null || return 0
  git -C "$S/src" log --format='%h %s%n%(trailers:key=Deploy,valueonly)' "$live..$1" 2>/dev/null |
    awk '/\[urgent\]/ { print $1 " says [urgent]"; exit } tolower($0) ~ /^urgent/ { print "a Deploy: urgent trailer"; exit }'
}

# Holds <sha> for a gap between the person's turns (above), then writes why it went to <out> (hold.json).
hold() {
  sha=$1 out=$2
  on='' said='' t=$(date +%s)
  while :; do
    age=$(($(date +%s) - t))
    why=$(urgent "$sha")
    if [ -n "$why" ]; then went="urgent ($why)"; break; fi
    if [ "$age" -ge "$HOLD_MAX_S" ]; then went="held $((age / 60)) min, the most it waits"; break; fi
    busy=$(between_turns)
    if [ -z "$busy" ]; then
      if [ -n "$on" ]; then went="between their turns"; else went="no turn of theirs running"; fi
      break
    fi
    [ -n "$on" ] || on=$busy
    [ "$said" = "$busy" ] || { say "holding $sha for a gap between their turns: $busy"; said=$busy; }
    sleep "$HOLD_POLL"
  done
  rm -f "$S/ship-now"
  [ -z "$on" ] || say "$sha goes: $went, held $((($(date +%s) - t) / 60)) min"
  # Seconds it held, what held it (null when nothing did), why it went; quotes kept out of the JSON.
  on=$(printf %s "$on" | tr -d '"\\')
  went=$(printf %s "$went" | tr -d '"\\')
  printf '{"held": %s, "on": %s, "went": "%s"}\n' "$(($(date +%s) - t))" "$(if [ -n "$on" ]; then printf '"%s"' "$on"; else echo null; fi)" "$went" >"$out"
}

rollback() {
  sha=$1 prev=$2
  [ "$(basename "$(readlink "$S/current")")" = "$sha" ] || { say "$sha isn't live; nothing to roll back"; return 0; }
  if [ -z "$prev" ] || [ ! -d "$S/releases/$prev" ]; then
    say "ROLLBACK impossible: no release before $sha"
    return 1
  fi
  # Fails closed: a live release stays when going back could leave saved data unreadable.
  if [ -f "$S/releases/$sha/proven" ]; then
    say "ROLLBACK refused: $sha is proven, and the stores may hold what only it reads"
    return 1
  fi
  if [ ! -f "$S/releases/$sha/stores-before" ] || [ "$(stores)" != "$(cat "$S/releases/$sha/stores-before")" ]; then
    say "ROLLBACK refused: $sha changed a store's schema (or its record is missing), which $prev may not read"
    return 1
  fi
  say "ROLLBACK $sha → $prev"
  touch "$S/releases/$sha/bad"
  lk 600 "$S/brain.lock" sh "$SELF" swap "$prev" "rollback-from-$sha"
  if healthy "http://127.0.0.1:$PORT" 60; then
    say "rolled back to $prev; healthy"
  else
    say "rolled back to $prev; STILL UNHEALTHY"
    return 1
  fi
}

watch() {
  sha=$1 prev=$2
  pid=$(core_pid)
  end=$(($(date +%s) + WATCH_MIN * 60))
  misses=0
  say "watching $sha for $WATCH_MIN min (pid $pid)"
  while [ "$(date +%s)" -lt "$end" ]; do
    sleep 10
    # A swap (or migrate) holds the brain: the core may be down on purpose.
    lk 0 "$S/brain.lock" true 2>/dev/null || { pid=''; continue; }
    [ "$(basename "$(readlink "$S/current")")" = "$sha" ] || { say "$sha superseded; watch ends"; return 0; }
    [ -n "$pid" ] || pid=$(core_pid)
    if [ "$(core_pid)" != "$pid" ]; then
      say "core restarted (pid $pid → $(core_pid))"
      rollback "$sha" "$prev"
      return 1
    fi
    if bun "$S/current/health.ts" "http://127.0.0.1:$PORT" >/dev/null 2>&1; then
      misses=0
    else
      misses=$((misses + 1))
      say "health miss $misses"
      if [ "$misses" -ge 3 ]; then
        rollback "$sha" "$prev"
        return 1
      fi
    fi
  done
  touch "$S/releases/$sha/proven"
  say "$sha proven"
}

# "Switch Host.app" from <dir>'s switch and provider-runtime (scripts/build-core.ts, for a Mac's
# target): signed as the old Switchboard host is (same identifier and Developer ID, so the same
# designated requirement), hardened, with what TCC asks. On any machine: its icon is made here, and
# rcodesign signs it (scripts/sign.sh).
bundle() {
  rel=$1
  app="$rel/Switch Host.app"
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  mv "$rel/switch" "$app/Contents/MacOS/switch"
  # A UUID of its own, not stock bun's, which Local Network privacy would name its children's by.
  bun "$(dirname "$SELF")/macho-uuid.ts" "$app/Contents/MacOS/switch" "$BUNDLE_ID" >/dev/null
  mv "$rel/provider-runtime" "$app/Contents/Resources/provider-runtime"
  ln -s "Switch Host.app/Contents/Resources/provider-runtime" "$rel/provider-runtime"
  icns "$(dirname "$SELF")/../apps/desktop/assets/brand/icon.iconset" "$app/Contents/Resources/AppIcon.icns"
  cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
<key>CFBundleName</key><string>Switch Host</string>
<key>CFBundleDisplayName</key><string>Switch Host</string>
<key>CFBundleExecutable</key><string>switch</string>
<key>CFBundleIconFile</key><string>AppIcon</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>$(date +%s)</string>
<key>CFBundleShortVersionString</key><string>$(git rev-parse --short=8 HEAD 2>/dev/null || basename "$rel" | cut -c1-8)</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSAppleEventsUsageDescription</key><string>Switch drives apps on this Mac.</string>
<key>NSContactsUsageDescription</key><string>Switch keeps your contacts.</string>
<key>NSCalendarsFullAccessUsageDescription</key><string>Switch keeps your calendars.</string>
<key>NSRemindersFullAccessUsageDescription</key><string>Switch keeps your reminders.</string>
<key>NSLocationWhenInUseUsageDescription</key><string>Switch knows where you are.</string>
<key>NSLocationUsageDescription</key><string>Switch knows where you are.</string>
<key>NSLocalNetworkUsageDescription</key><string>Switch reaches your devices.</string>
</dict></plist>
PLIST
  ent="$rel/host.entitlements"
  cat > "$ent" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/>
<key>com.apple.security.automation.apple-events</key><true/>
<key>com.apple.security.personal-information.addressbook</key><true/>
<key>com.apple.security.personal-information.calendars</key><true/>
<key>com.apple.security.personal-information.location</key><true/>
</dict></plist>
PLIST
  sh "$(dirname "$SELF")/sign.sh" app "$app" "$ent"
}

# A macOS icon (.icns) from an .iconset folder's PNGs, as iconutil makes it, on any machine.
icns() {
  python3 - "$1" "$2" <<'PY'
import os, struct, sys
src, out = sys.argv[1:]
types = {"16x16": b"icp4", "16x16@2x": b"ic11", "32x32": b"icp5", "32x32@2x": b"ic12", "128x128": b"ic07",
         "128x128@2x": b"ic13", "256x256": b"ic08", "256x256@2x": b"ic14", "512x512": b"ic09", "512x512@2x": b"ic10"}
chunks = b""
for size, kind in types.items():
    path = os.path.join(src, f"icon_{size}.png")
    if os.path.exists(path):
        data = open(path, "rb").read()
        chunks += kind + struct.pack(">I", len(data) + 8) + data
open(out, "wb").write(b"icns" + struct.pack(">I", len(chunks) + 8) + chunks)
PY
}

# A bundle zipped as ditto packs it (the bundle's folder inside, its links kept), which a Mac's host
# unpacks with `ditto -x -k` (packages/core/src/release.ts), on any machine. Written beside, then
# renamed into place: a host may be fetching the one it replaces.
# Cap only preparation processes. No limit on the serving core or the swap.
budgeted() {
  if [ "$OS" = Linux ] && [ "$(conf prepared)" = actions ]; then
    systemd-run --user --scope --quiet --collect -p CPUQuota=50% -p MemoryHigh=768M "$@"
  else
    "$@"
  fi
}

zip_app() {
  if [ "$OS" = Darwin ]; then
    ditto -c -k --keepParent "$1" "$2.part"
  else
    budgeted python3 - "$1" "$2.part" <<'PY'
import os, shutil, stat, sys, time, zipfile
app, out = sys.argv[1:]
base = os.path.dirname(os.path.abspath(app))
def info(path, name):
    # Its own, not from_file's: that follows a link to a folder and names the link as a folder.
    st = os.lstat(path)
    folder = stat.S_ISDIR(st.st_mode)
    i = zipfile.ZipInfo(name + "/" if folder else name, time.localtime(max(st.st_mtime, 315532800))[:6])
    i.create_system = 3
    i.external_attr = (st.st_mode & 0xFFFF) << 16 | (0x10 if folder else 0)
    return i, st
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    i, _ = info(app, os.path.basename(os.path.abspath(app)))
    z.writestr(i, b"")
    for root, dirs, files in os.walk(os.path.abspath(app)):
        for name in sorted(dirs) + sorted(files):
            path = os.path.join(root, name)
            rel = os.path.relpath(path, base)
            i, st = info(path, rel)
            if stat.S_ISLNK(st.st_mode):
                i.compress_type = zipfile.ZIP_STORED
                z.writestr(i, os.readlink(path))
            elif stat.S_ISDIR(st.st_mode):
                z.writestr(i, b"")
            else:
                # Stream a signed host rather than buffering hundreds of MB twice.
                i.compress_type = zipfile.ZIP_DEFLATED
                i._compresslevel = 1
                i.file_size = st.st_size
                with open(path, "rb") as f, z.open(i, "w") as dst:
                    shutil.copyfileobj(f, dst, 1 << 20)
PY
  fi
  mv "$2.part" "$2"
}

# Each Mac bundle of the release notarized and stapled, then packed again for the hosts that haven't
# fetched it yet (the signature is the same; the ticket is new), after the canary. Apple being slow
# or down never blocks a deploy: those hosts take it signed.
notarize() {
  rel=$1 ok=0
  for out in "$rel"/host-darwin-*/; do
    [ -d "$out/Switch Host.app" ] || continue
    if sh "$(dirname "$SELF")/sign.sh" notarize "$out/Switch Host.app" 5; then
      # Packed in scratch and placed, as the build's outputs are (build).
      w=$(scratch)
      zip_app "$out/Switch Host.app" "$w/$(basename "${out%/}").zip" && place "$w/$(basename "${out%/}").zip" "$rel" || ok=1
      rm -rf "$w"
    else
      ok=1
    fi
    rm -rf "$out"
  done
  return $ok
}

# Its own lane: the desktop app (apps/desktop, in Rust), compiled by GitHub on a hosted Mac
# (scripts/hosted-app.sh; begun as its release's ship is, so it's done about when that's live), then
# named, signed, notarized and published here to its update feed, ~/.switch/updates-gpui, served on
# the tailnet's port 8446 (units), as the live app (appId, the switchboard scheme). Once it's done it
# goes on with the release live by then, so landings meanwhile are one build: the newest. Each Mac's
# app updates itself from the feed.
#   ~/.switch/updates-gpui/update.json         {"version","hash","url","sha256"}
#   ~/.switch/updates-gpui/Switch-<sha>.zip    the app, as ditto packs it
app() {
  sha=$1 t=$(now) rc=0
  app_build "$sha" >"$LOGS/app-build.log" 2>&1 || rc=$?
  last=$(tail -1 "$LOGS/app-build.log")
  case $rc in
    0)
      say "app $sha published in $(since "$t") s ($last)"
      app_published "$sha"
      ;;
    75) say "app $sha: $last" ;;
    *)
      tail -20 "$LOGS/app-build.log"
      say "app $sha FAILED: $last"
      ;;
  esac
  # Never back to an older one, after a rollback.
  newest=$(live)
  git -C "$S/src" merge-base --is-ancestor "$sha" "$newest" 2>/dev/null || return 0
  # Its own again only if the newer landing whose build took its place never went live: a ship under
  # way has this lane when it does.
  [ "$newest" != "$sha" ] || { [ "$rc" = 75 ] && lk 0 "$S/ship.lock" true 2>/dev/null; } || return 0
  # That release's own copy goes on: its scripts are called as it calls them.
  exec sh "$S/releases/$newest/ship.sh" app "$newest"
}

# <sha>'s app on the feed. Called where sh ignores errexit, so each step says when it fails; 75 when
# a newer landing's build took its place.
app_build() {
  sha=$1
  work=$S/app-work
  rm -rf "$work" && mkdir -p "$work/app" || return 1
  # The commit's own copies of what takes, names and signs it: this lane can outlive the release that
  # started it (Dec 20, "cannot stat").
  git -C "$S/src" archive "$sha" scripts apps/desktop/scripts | tar -x -C "$work" || return 1
  run=$(sh "$work/scripts/hosted-app.sh" start "$sha") && [ -n "$run" ] || { echo "GitHub didn't start its build"; return 1; }
  page=https://github.com/$GH_REPO/actions/runs/$run
  echo "building: $page"
  runs_hook
  how=$(SWITCH_URL=http://127.0.0.1:$PORT sh "$work/scripts/hosted-app.sh" ended "$run") || { echo "not built in 2 hours: $page"; return 1; }
  case $how in
    success) ;;
    cancelled) echo "a newer landing's build took its place: $page"; return 75 ;;
    *)
      gh run view "$run" --log-failed | tail -40
      echo "its build ended in $how: $page"
      return 1
      ;;
  esac
  sh "$work/scripts/hosted-app.sh" take "$run" "$sha" "$work/app" || { echo "its build wasn't taken: $page"; return 1; }
  version="0.1.$(date +%s)"
  app=$work/Switchboard.app
  mv "$work/app/Switch.app" "$app" || return 1
  SWITCH_APP_NAME=Switchboard SWITCH_APP_ID=$APP_ID SWITCH_APP_VERSION=$version SWITCH_APP_SCHEME=switchboard \
    SWITCH_GPUI_UPDATES="https://$(tailnet_self):8446" sh "$work/apps/desktop/scripts/info.sh" "$app" || return 1
  # Never an unsigned build on the feed, even when the old one there is still usable.
  sh "$work/scripts/sign.sh" app "$app" "$work/app/app.entitlements" || return 1
  sh "$work/scripts/sign.sh" notarize "$app" 15 || echo "not notarized (signed)"
  feed=$S/updates-gpui
  zip=Switch-$sha.zip
  rm -rf "$feed.new" && mkdir -p "$feed.new" && zip_app "$app" "$feed.new/$zip" || return 1
  if [ "$OS" = Darwin ]; then sum=$(shasum -a 256 "$feed.new/$zip"); else sum=$(sha256sum "$feed.new/$zip"); fi
  printf '{"version":"%s","hash":"%s","url":"%s","sha256":"%s"}\n' "$version" "$sha" "$zip" "${sum%% *}" >"$feed.new/update.json"
  rm -rf "$feed.old" && { [ ! -d "$feed" ] || mv "$feed" "$feed.old"; } && mv "$feed.new" "$feed" || return 1
  rm -rf "$work"
  echo "$version, $page"
}

# The repository's webhook to the core's own address, which says each run's end: made once, moved when
# the address does. A core without a public address has none, and is asked every 10 min.
runs_hook() {
  to=$(curl -sf -m 10 "http://127.0.0.1:$PORT/runs/hook") && [ -n "$to" ] || return 0
  had=$(gh api "repos/$GH_REPO/hooks" --jq '[.[] | select(.config.url | contains("/in/_core/"))][0] // empty | "\(.id) \(.config.url)"') || return 0
  [ "${had#* }" != "$to" ] || return 0
  id=${had%% *}
  gh api -X "$([ -z "$id" ] && echo POST || echo PATCH)" "repos/$GH_REPO/hooks${id:+/$id}" -f name=web -F active=true \
    -f 'events[]=workflow_run' -f "config[url]=$to" -f 'config[content_type]=json' >/dev/null || echo "no webhook for its runs"
}

# The app's publish, recorded in the brain (deploy.app_published {release, version}) so a wait on
# an app update expects on it, never watches the feed.
app_published() {
  version=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$S/updates-gpui/update.json" 2>/dev/null)
  [ -n "$version" ] || { say "app $1: no version in the feed to record"; return 0; }
  curl -sf -m 15 --retry 4 --retry-all-errors --retry-delay 3 -X POST -H 'content-type: application/json' \
    --data "{\"release\": \"$1\", \"version\": \"$version\"}" "http://127.0.0.1:$PORT/app-published" >/dev/null ||
    say "app $1: the core didn't record its publish"
}

units() {
  if [ "$OS" != Darwin ]; then
    units_linux
    return 0
  fi
  # The desktop app's update feed (~/.switch/updates-gpui): on loopback, and to the tailnet as HTTPS
  # on port 8446 (its updater takes nothing else) through Tailscale Serve.
  for feed in "updates-gpui 4881 8446"; do
    set -- $feed
    "$TAILSCALE" serve --bg --https="$3" "http://127.0.0.1:$2" >/dev/null
    mkdir -p "$S/$1"
    cat > "$HOME/Library/LaunchAgents/ax.switch.$1.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ax.switch.$1</string>
<key>ProgramArguments</key><array><string>/usr/bin/python3</string><string>-m</string><string>http.server</string><string>$2</string><string>--bind</string><string>127.0.0.1</string><string>--directory</string><string>$S/$1</string></array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>$LOGS/$1.log</string>
<key>StandardErrorPath</key><string>$LOGS/$1.log</string>
</dict></plist>
PLIST
  done
  # The deploy's watch on main (scripts/deploy.sh poll), every 20 s, the live release's copy; what it
  # starts outlives it (AbandonProcessGroup).
  cat > "$HOME/Library/LaunchAgents/ax.switch.deploy-watch.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ax.switch.deploy-watch</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>$S/current/deploy.sh</string><string>poll</string></array>
<key>StartInterval</key><integer>20</integer>
<key>RunAtLoad</key><true/>
<key>AbandonProcessGroup</key><true/>
<key>StandardOutPath</key><string>$LOGS/deploy.log</string>
<key>StandardErrorPath</key><string>$LOGS/deploy.log</string>
</dict></plist>
PLIST
  # Legacy sync is off: imports only run at an operator's explicit request.
  launchctl disable "$DOMAIN/ax.switch.migrate"
  launchctl bootout "$DOMAIN/ax.switch.migrate" 2>/dev/null || true
  rm -f "$HOME/Library/LaunchAgents/ax.switch.migrate.plist" "$HOME/Library/LaunchAgents/ax.switch.migrate.plist.loaded"
  # Loaded again only when its settings changed (kept as .loaded, as Switchboard's install-agent).
  for label in ax.switch.updates-gpui ax.switch.deploy-watch; do
    plist=$HOME/Library/LaunchAgents/$label.plist
    if cmp -s "$plist" "$plist.loaded" && launchctl print "$DOMAIN/$label" >/dev/null 2>&1; then continue; fi
    launchctl bootout "$DOMAIN/$label" 2>/dev/null || true
    for _ in $(seq 40); do
      launchctl print "$DOMAIN/$label" >/dev/null 2>&1 || break
      sleep 0.25
    done
    launchctl enable "$DOMAIN/$label"
    launchctl bootstrap "$DOMAIN" "$plist"
    cp "$plist" "$plist.loaded"
  done
}

# On Linux: the deploy's watch on main, and the desktop app's update feed (~/.switch/updates-gpui,
# which its lane publishes), on loopback as a systemd user unit and to the tailnet through Tailscale
# Serve on its port, as on a Mac. Tailscale Serve needs this user as its operator (`sudo tailscale set --operator=$USER`).
units_linux() {
  mkdir -p "$S/updates-gpui" "$HOME/.config/systemd/user" "$LOGS"
  changed=''
  for feed in "updates-gpui 4881 8446"; do
    set -- $feed
    unit=$HOME/.config/systemd/user/switch-$1.service
    cat > "$unit.new" <<UNIT
[Unit]
Description=Switch: the $1 feed

[Service]
ExecStart=/usr/bin/python3 -m http.server $2 --bind 127.0.0.1 --directory $S/$1
Restart=always
RestartSec=2
StandardOutput=append:$LOGS/$1.log
StandardError=append:$LOGS/$1.log

[Install]
WantedBy=default.target
UNIT
    if cmp -s "$unit.new" "$unit"; then rm -f "$unit.new"; else mv "$unit.new" "$unit"; changed="$changed switch-$1.service"; fi
    "$TAILSCALE" serve --bg --https="$3" "http://127.0.0.1:$2" >/dev/null 2>&1 || say "Tailscale Serve refused port $3 (is $(id -un) its operator?)"
  done
  # The deploy's watch on main (scripts/deploy.sh poll), every 20 s, the live release's copy.
  unit=$HOME/.config/systemd/user/switch-deploy-watch
  cat > "$unit.service" <<UNIT
[Unit]
Description=Switch: the deploy's watch on main

[Service]
Type=oneshot
ExecStart=/bin/sh $S/current/deploy.sh poll
Environment=PATH=$PATH
StandardOutput=append:$LOGS/deploy.log
StandardError=append:$LOGS/deploy.log
UNIT
  cat > "$unit.timer.new" <<UNIT
[Unit]
Description=Switch: the deploy's watch on main, every 20 s

[Timer]
OnBootSec=30
OnUnitActiveSec=20
AccuracySec=1

[Install]
WantedBy=timers.target
UNIT
  if cmp -s "$unit.timer.new" "$unit.timer"; then rm -f "$unit.timer.new"; else mv "$unit.timer.new" "$unit.timer"; changed="$changed switch-deploy-watch.timer"; fi
  systemctl --user daemon-reload
  for u in switch-updates-gpui.service switch-deploy-watch.timer; do
    systemctl --user enable "$u" >/dev/null 2>&1 || true
    case " $changed " in
      *" $u "*) systemctl --user restart "$u" ;;
      *) systemctl --user start "$u" ;;
    esac
  done
}

# Landings coalesce between ships, never during one: a ship that has begun goes live (or fails),
# whatever lands meanwhile, and as it ends (deployed, failed or live already) the newest landing
# ships next, all of those at once. Giving up a release in flight for the newest starved deploys:
# with a landing a minute and a ship taking ten, each was overtaken and none went live (Dec 8).
# A deploy waiting on ship.lock ships main whichever landing it came for (scripts/deploy.sh), and
# one is started here too, in case none waits (it gave up, or its session died); the one that comes
# second finds main live and stops. A release that failed is named in ~/.switch/failed, so the
# deploys waiting don't each build it again.
next_round() {
  status=$?
  [ -z "${work:-}" ] || rm -rf "$work"
  [ "$status" = 75 ] || [ "$status" = 0 ] || [ "$(live)" = "${sha:-}" ] || echo "${sha:-}" > "$S/failed"
  git -C "$S/src" fetch -q origin 2>/dev/null || true
  newest=$(git -C "$S/src" rev-parse origin/main 2>/dev/null) || return 0
  [ "$newest" != "${sha:-}" ] && [ "$newest" != "$(live)" ] || return 0
  say "$newest landed while ${sha:-a ship} ran; it ships next"
  deploy_next "$newest"
}

# The live release's scripts/deploy.sh for <sha>, as the deploy-watch unit runs it, in a session of
# its own: never ~/.switch/src's copy, which that deploy's checkout rewrites as it runs.
deploy_next() {
  if [ "$OS" != Darwin ]; then
    systemd-run --user --quiet --collect -p StandardOutput=append:"$LOGS/deploy.log" -p StandardError=append:"$LOGS/deploy.log" \
      --setenv=PATH="$PATH" sh "$S/current/deploy.sh" "$1"
  else
    nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' sh "$S/current/deploy.sh" "$1" >>"$LOGS/deploy.log" 2>&1 </dev/null &
  fi
}

# The release the core runs.
live() { basename "$(readlink "$S/current" 2>/dev/null || echo none)"; }

# The canaries before this one: the median of how soon each served, from the last 10 deploys'
# records (deploy.landed), or nothing before there are 3.
canary_base() {
  [ -f "$S/brain.db" ] || return 0
  sqlite3 -readonly -cmd ".timeout 2000" "$S/brain.db" \
    "SELECT json_extract(payload, '$.canary.served') FROM events WHERE type = 'deploy.landed' ORDER BY seq DESC LIMIT 10;" 2>/dev/null |
    grep -E '^[0-9.]+$' | sort -n | awk '{ v[NR] = $1 } END { if (NR >= 3) printf "%.1f", v[int((NR + 1) / 2)] }'
}

# The canary: the new core beside the live one, on a copy of the brain, with nothing heavy beside
# it: it starts and serves its snapshot and widgets (a real turn is tested in dev). As a canary
# (SWITCH_CANARY) it runs no extensions, pushes or autonomy and catches up on nothing. The last
# deploy's tidy (compressing backups) finishes first, and this one's notarization waits until after
# it. Run where the core runs; fails (exit 1) with the live core untouched, the release marked bad.
canary() {
  rel=$1 t0=${2:-$(now)}
  cleared 900 tidy.lock "the last deploy's tidy" || true
  canary=$S/canary
  # A free port, never a fixed one: other cores run on this machine too.
  CANARY_PORT=$(free_port)
  rm -rf "$canary" 2>/dev/null || true
  mkdir -p "$canary"
  # The canary's brain, kept between deploys (canary-brain, beside it) and brought up to date with
  # the live one: only what changed since is written (refresh, os.sh). Its WAL and shared memory are
  # the last canary's, gone first; the live WAL is copied beside it. Both inside a read transaction:
  # while it's open no checkpoint backfills past what the WAL still holds and the WAL isn't
  # restarted, so the two open as one consistent brain.
  cbrain=$S/canary-brain/brain.db
  # A protected host uses its independent canary fixture. Never rescan the live
  # database and its duplicate on a serving disk. No fixture means no rollout.
  if [ "$(conf prepared)" = actions ]; then
    [ -s "$cbrain" ] && [ ! "$cbrain" -ef "$S/brain.db" ] &&
      sqlite3 -readonly -bail "$cbrain" 'SELECT seq FROM events ORDER BY seq DESC LIMIT 1' | grep -Eq '^[1-9][0-9]*$' ||
      { say "FAILED: missing or unusable independent canary fixture"; exit 1; }
    say "canary on the independent fixture, not a fresh snapshot"
  elif [ -f "$S/brain.db" ]; then
    mkdir -p "$S/canary-brain"
    rm -f "$cbrain-wal" "$cbrain-shm" "$cbrain-journal"
    cpy="sh '$SELF' refresh '$S/brain.db' '$cbrain' >'$canary/refresh.out' && { [ ! -f '$S/brain.db-wal' ] || cp '$S/brain.db-wal' '$cbrain-wal'; }"
    sqlite3 -readonly -bail -cmd ".timeout 10000" "$S/brain.db" >/dev/null <<SQL
BEGIN;
SELECT count(*) FROM sqlite_schema;
.system $cpy
COMMIT;
SQL
    [ -s "$canary/refresh.out" ] && [ -f "$cbrain" ] || { rm -rf "$canary" "$S/canary-brain"; say "FAILED: no copy of the brain for the canary"; exit 1; }
    say "canary brain refreshed: $(cat "$canary/refresh.out")"
  fi
  : >"$LOGS/canary.log"
  stop_canary
  tp=$(now)
  bin=$(core_bin "$rel")
  # A brain this build can't open (events no upcast reads, a newer build's tables) fails here, with
  # the live core untouched, rather than in the swap.
  if ! SWITCH_DIR=$canary SWITCH_CONFIG=$S/config.json SWITCH_BRAIN=$cbrain \
    budgeted "$bin" prepare >>"$LOGS/canary.log" 2>&1; then
    tail -5 "$LOGS/canary.log"
    rm -rf "$canary" 2>/dev/null || true
    touch "$rel/bad"
    say "FAILED canary: its brain wouldn't prepare; live core untouched"
    exit 1
  fi
  prepared=$(since "$tp")
  say "canary brain prepared in $prepared s"
  # The private fixture above still gates schema compatibility. Boot the
  # release here on the small generated log; CI already booted the large one.
  if [ "$(conf prepared)" = actions ]; then
    cbrain=$canary/brain.db
    cp "$rel/canary.db" "$cbrain"
    [ "$(sqlite3 -readonly -bail "$cbrain" 'SELECT max(seq) FROM events')" = 288 ] ||
      { say "FAILED: missing or invalid hosted fixture"; exit 1; }
  fi
  # Its brain read once through, so the turn test times the core, not a cold disk: only where the
  # two brains fit in memory together. Where they don't (an 8.2 GB brain in 7 GB), the read pushed
  # the live brain out of the cache, and the live core's next reads waited on the disk the read kept
  # busy, its thread held 1-12 s at a time while it ran (Dec 8 22:24, Dec 9 05:33). Unwarmed, the
  # canary reads only what it needs, from the disk.
  warmed=0
  if [ "$(conf prepared)" != actions ] && [ $(($(size "$cbrain") * 2)) -le $(($(memory) * 3 / 4)) ]; then
    tc=$(now)
    cat "$cbrain" >/dev/null
    warmed=$(since "$tc")
    say "canary brain warmed in $warmed s"
  else
    say "canary brain left cold: it and the live one don't fit in memory together"
  fi
  # Slow is past CANARY_SLOW s and twice the canaries before it (their median, from the deploys'
  # records), as Switchboard's canary judged its first words (scripts/canary.sh): a slow try gets
  # one more, and slow again fails.
  base=$(canary_base)
  for try in 1 2; do
    ts=$(now)
    start_canary "$bin" "$canary" "$cbrain"
    ok=1
    for _ in $(seq 150); do
      bun "$rel/health.ts" "http://127.0.0.1:$CANARY_PORT" >/dev/null 2>&1 && { ok=0; break; }
      sleep 0.2
    done
    served=$(since "$ts")
    [ "$ok" = 0 ] && say "canary served its snapshot $served s after start${base:+ (before: $base s)}"
    [ "$ok" = 0 ] && { bun "$rel/health.ts" "http://127.0.0.1:$CANARY_PORT" || ok=1; }
    stop_canary
    [ "$ok" = 0 ] || break
    if awk -v s="$served" -v b="${base:-0}" -v f="$CANARY_SLOW" 'BEGIN { exit !(s > f && (b == 0 || s > 2 * b)) }'; then
      if [ "$try" = 1 ]; then say "canary slow: one more try"; continue; fi
      say "canary slow again: $served s, past $CANARY_SLOW s and twice the $base s before it"
      ok=1
    fi
    break
  done
  printf '{"prepared": %s, "warmed": %s, "served": %s}\n' "$prepared" "$warmed" "$served" >"$rel/canary.json"
  rm -rf "$canary" 2>/dev/null || true
  # Its copy, warmed beside the live brain, pushed some of the live one out of memory: read back in
  # at background priority while the turns finish, so the swap's next core starts warm.
  [ "$warmed" = 0 ] || detach "$SELF" warm
  if [ "$ok" != 0 ]; then
    tail -5 "$LOGS/canary.log"
    touch "$rel/bad"
    say "FAILED canary; live core untouched"
    exit 1
  fi
  say "canary healthy ($(since "$t0") s)"
}

# The canary under backup.lock, so no backup runs beside it: a backup reads the whole brain and
# compresses it, and the canary's cold brain read waited on the disk it kept busy (served in 79 s,
# then 138.7 s against 8 s, Dec 10 03:32-03:36, beside the 3:30 nightly). The backup's background
# priority didn't hold it off: Linux's idle I/O class is BFQ's alone. One running is waited out
# (15 min at most, then the canary runs beside it); one due meanwhile waits for the canary's end.
# Not where backups are paced (service-only: backup.ts, detach) and the canary reads no whole brain:
# nine beside a swap's, paced alike, served as soon as those alone (16.8 s, 18.0 s, Dec 13 to 18),
# and waiting cost a deploy 3 min, 14 at worst (Dec 22).
held_canary() {
  if grep -q '"service-only"' "$S/config.json" 2>/dev/null; then
    sh "$SELF" canary "$sha" "$t0" || exit 1
    return 0
  fi
  rm -f "$rel/canary.ran"
  tq=$(now)
  lk 900 "$S/backup.lock" sh "$SELF" canary-held "$sha" "$t0" "$tq" && { rm -f "$rel/canary.ran"; return 0; }
  [ ! -f "$rel/canary.ran" ] || exit 1
  say "backup still running: deferring canary"; exit 75
}

# The canary's job: launchd's like the core (not a child of this ssh session: only the login session
# reaches the keychain that the agent's subscriptions sign in with), or a transient systemd unit.
start_canary() {
  bin=$1 canary=$2 cbrain=$3
  if [ "$OS" != Darwin ]; then
    set --
    if [ "$(conf prepared)" = actions ]; then
      set -- -p CPUQuota=80% -p Nice=15 -p MemoryHigh=640M -p MemoryMax=1G -p IOSchedulingClass=idle
    fi
    systemd-run --user --quiet --collect "$@" --unit=switch-canary -p TimeoutStopSec=10 \
      -p EnvironmentFile=-"$S/core.env" -p StandardOutput=append:"$LOGS/canary.log" -p StandardError=append:"$LOGS/canary.log" \
      --setenv=PATH="$PATH" --setenv=SWITCH_DIR="$canary" --setenv=SWITCH_CONFIG="$S/config.json" \
      --setenv=SWITCH_HOST=127.0.0.1 --setenv=SWITCH_PORT="$CANARY_PORT" --setenv=SWITCH_BRAIN="$cbrain" \
      --setenv=CLOCK_STATE="$canary/clock.json" --setenv=SWITCH_CANARY=true "$bin"
    return 0
  fi
  key=$(zsh -lc 'printf %s "${AI_GATEWAY_API_KEY:-}"')
  cplist=$canary/ax.switch.canary.plist
  umask 077
  cat > "$cplist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ax.switch.canary</string>
<key>ProgramArguments</key><array><string>$bin</string></array>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>$PATH</string>
<key>AI_GATEWAY_API_KEY</key><string>$key</string>
<key>SWITCH_DIR</key><string>$canary</string>
<key>SWITCH_CONFIG</key><string>$S/config.json</string>
<key>SWITCH_HOST</key><string>127.0.0.1</string>
<key>SWITCH_PORT</key><string>$CANARY_PORT</string>
<key>SWITCH_BRAIN</key><string>$cbrain</string>
<key>CLOCK_STATE</key><string>$canary/clock.json</string>
<key>SWITCH_CANARY</key><string>true</string>
</dict>
<key>RunAtLoad</key><true/>
<key>ExitTimeOut</key><integer>10</integer>
<key>StandardOutPath</key><string>$LOGS/canary.log</string>
<key>StandardErrorPath</key><string>$LOGS/canary.log</string>
</dict></plist>
PLIST
  umask 022
  launchctl bootstrap "$DOMAIN" "$cplist"
}

stop_canary() {
  if [ "$OS" != Darwin ]; then
    systemctl --user stop switch-canary 2>/dev/null || true
    systemctl --user reset-failed switch-canary 2>/dev/null || true
  else
    launchctl bootout "$DOMAIN/ax.switch.canary" 2>/dev/null || true
  fi
}

# After the swap, on the core's machine: the swap's backup tested where it landed, every store to the
# backup disk (with the brain as it was before this build's migration: the core runs backup.sh,
# which takes the backup's .zst, and tells the agent if it fails), then the tidy and the watch.
after() {
  sha=$1 prev=$2 shipped=${3:-}
  [ -n "$prev" ] && echo "$prev" > "$S/previous"
  me=$S/releases/$sha/ship.sh
  [ -f "$me" ] || me=$SELF
  detach "$me" landed "$sha" "$prev" "$shipped"
  detach "$me" backed-up "$sha"
  detach "$me" tidy-bg
  detach "$me" watch "$sha" "$prev"
}

# The landing's record in the brain (deploy.landed, which measures.ts reads for regressions): the
# swap's times and steps (landed.json), the canary's (canary.json) and when the ship began, sent to
# the core, which records it once the hosts the core before it had are linked again.
landed() {
  sha=$1 prev=$2 shipped=$3
  rel=$S/releases/$sha
  [ -f "$rel/landed.json" ] || { say "$sha: no landing to record"; return 0; }
  canary=$(cat "$rel/canary.json" 2>/dev/null || echo null)
  hosts=$(sed -n 's/.*"hosts": \([0-9]*\).*/\1/p' "$rel/landed.json")
  body=$(sed 's/}$//' "$rel/landed.json" | sed 's/, "hosts": [0-9]*//')
  was=null
  [ -z "$prev" ] || was="\"$prev\""
  held=$(cat "$rel/hold.json" 2>/dev/null || true)
  body="$body, \"release\": \"$sha\", \"previous\": $was, \"shippedAt\": ${shipped:-null}, \"canary\": $canary${held:+, \"held\": $held}}"
  said=$(curl -sf -m 200 -X POST -H 'content-type: application/json' --data "$body" "http://127.0.0.1:$PORT/deployed?hosts=${hosts:-0}" || echo failed)
  say "$sha landing recorded: $said"
}

# The swap's backup tested where it landed, as soon as it has, then handed to the core's backup.
backed_up() {
  sha=$1
  b=$(deploy_backups | grep -E "^[0-9]{8}-[0-9]{6}-$sha\.db\.zst$" | head -1)
  [ -n "$b" ] || { say "FAILED: missing swap backup for $sha"; return 1; }
  (set -o pipefail; uncached in "$S/backups/$b" | zstd -q -t) 2>/dev/null || { say "FAILED: the swap's backup $b is damaged"; return 1; }
  curl -sf -m 15 --retry 4 --retry-all-errors --retry-delay 5 -X POST "http://127.0.0.1:$PORT/backup?label=$sha&brain=$S/backups/${b%.zst}" >/dev/null ||
    say "backup: the core didn't take it"
}

# A lane of this script that outlives the session that started it (a deploy's ssh, its shell).
detach() {
  script=$1
  shift
  if [ "$OS" != Darwin ]; then
    # nice alone lets compression take a whole CPU. Bound the entire backup
    # pipeline, not the swap, live core, health watch or print services.
    case "$1" in
      swap-backup|backed-up|tidy-bg)
        if [ "$(conf prepared)" = actions ]; then
          systemd-run --user --quiet --collect -p CPUQuota=30% --setenv=SWITCH_BACKUP_MIB=16 \
            -p StandardOutput=append:"$LOGS/ship.log" -p StandardError=append:"$LOGS/ship.log" \
            --setenv=PATH="$PATH" sh "$script" "$@"
          return
        fi ;;
    esac
    systemd-run --user --quiet --collect -p StandardOutput=append:"$LOGS/ship.log" -p StandardError=append:"$LOGS/ship.log" \
      --setenv=PATH="$PATH" sh "$script" "$@"
  else
    nohup sh "$script" "$@" >>"$LOGS/ship.log" 2>&1 </dev/null &
  fi
}

ship() {
  sha=$1
  trap next_round EXIT
  t0=$(now)
  rel=$S/releases/$sha
  say "ship $sha"
  # The mark of the rounds a release once gave up its place in (they're gone), and of the last failure.
  rm -f "$S/tripped" "$S/failed"
  # Live already: building it again would replace the live release (and its proven mark) and swap
  # the core for nothing, and a failed swap would then roll back past a release that's proven.
  if [ "$(live)" = "$sha" ] && [ ! -f "$rel/bad" ]; then
    say "$sha is live already"
    lk - "$S/landings.lock" sh "$SELF" settle
    exit 0
  fi
  preflight
  # The desktop app's build, begun now: it's done about when this is live, for its lane (app), which
  # begins it again should this not have.
  [ -n "${SWITCH_SHIP_DIR:-}" ] || sh scripts/hosted-app.sh start "$sha" >/dev/null 2>&1 &
  build
  ready
  prev=$(live)
  [ "$prev" = none ] && prev=''
  [ "$prev" = "$sha" ] && prev=$(cat "$S/previous" 2>/dev/null || echo '')
  [ -n "$prev" ] && echo "$prev" > "$S/previous"
  # The last swap's backup still has the brain: waited out here, since the gap between turns looked
  # for next would be gone by its end.
  cleared 900 swap-backup.lock "the last swap's backup" || { say "the last swap's backup is still running after 15 min"; exit 75; }
  hold "$sha" "$rel/hold.json"
  wait_for_turns "$sha"
  go_live
  say "DEPLOYED $sha in $(since "$t0") s"
  lk - "$S/landings.lock" sh "$rel/ship.sh" settle
  lanes
}

# What a ship needs before it builds: the host's id, signing, and room.
preflight() {
  [ -n "$BUNDLE_ID" ] || { say "FAILED: ~/.switch/deploy.json needs hostId"; exit 1; }
  missing=$(sh "$(dirname "$SELF")/sign.sh" check)
  [ -z "$missing" ] || { say "FAILED: can't sign a Mac's bundle here: $missing (DEPLOY.md: Signing)"; exit 1; }
  # Room for what a deploy writes at most: a release the size of the live one, and the brain once
  # more (the canary's clone, then the swap's, each holding every page its build's prepare rewrites).
  free=$(df -k "$S" | awk 'NR==2 { print $4 }')
  release=$(du -sk "$S/releases/$(live)/" 2>/dev/null | cut -f1)
  brain=$(size "$S/brain.db")
  need=$((${release:-0} + brain / 1024))
  if [ "$free" -lt "$need" ]; then
    say "FAILED: $((free / 1048576)) GB free, a deploy needs $((need / 1048576 + 1)) GB (a release and the brain once more)"
    exit 1
  fi
}

compile_target() {
  if [ "$prepared" = actions ]; then
    [ -x "$1/switch" ] && [ -d "$1/provider-runtime" ]
  else
    behind bun scripts/build-core.ts "$1" "bun-$2"
  fi
}

# The checks, then $sha built and signed into $rel, for every host's target.
build() {
  # Every host runs this release (packages/core/src/release.ts), so it carries a build for each
  # target a host has said it runs (the core keeps them in host-targets) and for this machine's,
  # which the core runs: each one's platform packages are installed too.
  native=$(uname -s | tr '[:upper:]' '[:lower:]')-$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
  targets=$( { cat "$S/host-targets" 2>/dev/null || true; echo "$native"; } | sort -u)
  prepared=$(conf prepared)
  if grep -q '"service-only"' "$S/config.json" 2>/dev/null && [ "$prepared" != actions ]; then
    say "service-only: remote preparation required"; exit 1
  fi
  if [ "$prepared" = actions ]; then
    [ "$native" = linux-x64 ] || { say "unsupported prepared target: $native"; exit 1; }
    run=$(gh run list --branch main --workflow check.yml --event push --commit "$sha" --json databaseId --jq '.[0].databaseId // empty')
    [ -n "$run" ] || { say "no main checks yet"; exit 75; }
    timeout 1500 gh run watch "$run" --exit-status --interval 15 >"$LOGS/check.log" 2>&1 || { say "main checks or preparation failed"; exit 1; }
    [ "$(gh run view "$run" --json headSha --jq .headSha)" = "$sha" ] || exit 1
  elif [ -n "$prepared" ]; then
    say "unknown preparation worker"; exit 1
  else
  platforms=''
  for t in $targets; do platforms="$platforms --os=${t%-*} --cpu=${t#*-}"; done
  # shellcheck disable=SC2086
  behind bun install --frozen-lockfile --filter '!./extensions/*' $platforms >/dev/null   # extensions install alone
  # BUN_BE_BUN: a `bun` its scripts find in Bun's shared node shim may be the live core's binary
  # (packages/core/src/main.ts), which is bun only with it.
  BUN_BE_BUN=1 behind bun run check >"$LOGS/check.log" 2>&1 || { tail -20 "$LOGS/check.log"; say "FAILED checks"; exit 1; }
  fi
  say "checks passed ($(since "$t0") s)"

  rm -rf "$rel" && mkdir -p "$rel"
  # Each output made in scratch (memory, on Linux) and placed in $rel past the file cache
  # (place, in os.sh): written through the cache, they were flushed in bursts the core's reads
  # waited behind.
  # One build runs at a time (ship.lock): one left by a build that was killed goes. next_round
  # removes this one, however the ship ends.
  rm -rf /dev/shm/switch-build.* 2>/dev/null || true
  work=$(scratch)
  if [ "$prepared" = actions ]; then
    case "$work" in /dev/shm/*) ;; *) say "no memory scratch"; exit 75;; esac
    # Resumed, and cut only by stalling (fetch-artifact.sh); a link at 170 KB/s needs half an hour for it.
    background timeout 5400 sh scripts/fetch-artifact.sh "$run" prepared "$work"
    background tar -xf "$work/prepared.tar" -C "$work"
    rm "$work/prepared.tar"
    mkdir "$work/host-linux-x64"
    background tar -xzf "$work/host-linux-x64.tar.gz" -C "$work/host-linux-x64"
    [ "$(cat "$work/revision")" = "$sha" ] || exit 1
    place "$work/canary.db" "$rel"
  else
    behind bun build --compile packages/migrate/src/main.ts --outfile "$work/switch-migrate" >/dev/null
  fi
  place "$work/switch-migrate" "$rel"
  cp scripts/connection-pair.py scripts/ship.sh scripts/os.sh scripts/health.ts scripts/backup.sh scripts/sign.sh scripts/deploy.sh "$rel/"
  # Each target's binary and provider runtime, as the hosts take them: a Mac's as "Switch Host.app",
  # signed and zipped (kept unpacked until it's notarized), any other's as scripts/install-host.sh
  # lays it out. A Mac's that won't build or sign fails the deploy, since its hosts couldn't follow
  # the core; another's is said, and its hosts stay where they are.
  for t in $targets; do
    out=$work/host-$t
    case $t in
      darwin-*)
        if compile_target "$out" "$t" >"$LOGS/build-$t.log" 2>&1 &&
          budgeted nice -n 10 sh "$SELF" bundle "$out" >>"$LOGS/build-$t.log" 2>&1 && zip_app "$out/Switch Host.app" "$out.zip"; then
          # The bundle stays unpacked beside its zip until it's notarized (notarize).
          { place "$out.zip" "$rel" && place "$out" "$rel"; } || { say "FAILED to put the $t bundle in the release"; exit 1; }
          continue
        fi
        tail -5 "$LOGS/build-$t.log"
        say "FAILED to build and sign the $t bundle"
        exit 1
        ;;
    esac
    # Without a Mac's extended attributes (bsdtar's flags), which Linux's tar warns of.
    flags=''
    [ "$OS" != Darwin ] || flags='--no-xattrs --no-mac-metadata'
    # shellcheck disable=SC2086
    if compile_target "$out" "$t" >"$LOGS/build-$t.log" 2>&1 &&
      { [ "$prepared" = actions ] || COPYFILE_DISABLE=1 tar $flags -czf "$out.tar.gz" -C "$out" switch provider-runtime; }; then
      if [ "$OS" = Darwin ]; then sum=$(shasum -a 256 "$out.tar.gz"); else sum=$(sha256sum "$out.tar.gz"); fi
      echo "${sum%% *}" > "$rel/host-$t.tar.gz.sha256"
      place "$out.tar.gz" "$rel" || { say "FAILED to put the $t build in the release"; exit 1; }
      # The core's own, laid out as the release runs it (core_bin).
      if [ "$t" = "$native" ]; then
        { place "$out/switch" "$rel" && place "$out/provider-runtime" "$rel"; } || { say "FAILED to put the core's build in the release"; exit 1; }
      fi
    else
      tail -5 "$LOGS/build-$t.log"
      [ "$t" != "$native" ] || { say "FAILED: no $t build for the core"; exit 1; }
      say "NO $t build: its hosts stay on their release"
      rm -f "$out.tar.gz"
    fi
    rm -rf "$out"
  done
  rm -rf "$work"
  if [ "$OS" = Darwin ]; then
    ditto "$rel/host-$native/Switch Host.app" "$rel/Switch Host.app"
    ln -s "Switch Host.app/Contents/Resources/provider-runtime" "$rel/provider-runtime"
  fi
  say "$sha built and signed ($(since "$t0") s)"
}

# $rel's canary, the hosts told it comes next, and its Mac bundle notarized.
ready() {
  held_canary
  # The hosts on other machines fetch this release ahead, while it's notarized and waits for turns.
  told=$(curl -sf -m 10 -X POST "http://127.0.0.1:$PORT/hosts/next?release=$sha" || true)
  say "${told:-no} hosts told $sha comes next"
  if budgeted nice -n 19 sh "$SELF" notarize "$rel" >"$LOGS/notarize.log" 2>&1; then say "notarized ($(since "$t0") s)"; else say "NOT notarized; its Macs take it signed"; fi
}

# $sha swapped in for $prev, healthy, or rolled back.
go_live() {
  [ -f "$(unit_file)" ] || core_unit
  # The offline seal rewrites what a backup copies, so that swap alone has backup.lock: before
  # brain.lock, which a backup under way may be waiting for.
  alone=''
  [ ! -f "$S/seal-connections" ] || alone=-alone
  tw=$(now)
  if ! sh "$rel/ship.sh" "swap-in$alone" "$sha"; then
    # The swap has put a core back either way: <sha>'s, checked below, or the one before it.
    if [ "$(live)" != "$sha" ]; then
      say "FAILED: $sha's swap failed before it went live; ${prev:-the last release} still serves"
      exit 1
    fi
    say "$sha's swap failed after it went live"
  fi
  td=$(now)
  units
  if ! healthy "http://127.0.0.1:$PORT" 60 >/dev/null 2>&1; then
    say "live core unhealthy after the swap"
    rollback "$sha" "$prev"
    exit 1
  fi
  say "swapped in $(perl -e "printf '%.1f', $td - $tw") s; live core served $(since "$td") s after start"
}

# After a deploy: the swap's backup tested, the backup, the tidy and the watch; the desktop app's
# lane.
lanes() {
  after "$sha" "$prev" "$(ms "$t0")"
  # Detached like the other lanes: on Linux the deploy runs in a transient unit, whose end kills
  # whatever it left in its cgroup, a nohup'd lane too (no app published from 553cb0c9 to f5a4d231).
  # A standalone connection maintenance deploy changes no app inputs.
  if [ -f "$rel/seal-complete" ] && git -C "$S/src" diff --quiet "$prev" "$sha" -- \
    . ':!scripts/ship.sh' ':!scripts/seal-swap.sh' ':!DEPLOY.md'; then return 0; fi
  detach "$rel/ship.sh" app-bg "$sha"
}

case ${1:-} in
  # The swap holds brain.lock, so migrate never writes while the core changes hands.
  swap-in) lk 600 "$S/brain.lock" sh "$SELF" swap "$2" "$2" pause ;;
  swap-in-alone) lk - "$S/backup.lock" sh "$SELF" swap-in "$2" ;;
  # All that can hold the brain, waited out before a turn is paused: the last swap's backup, and a
  # nightly's copy of the live one, which gives way to brain.lock (backup.sh). Never the rest of a
  # backup, which reads copies of its own: beside one, paced, the core was down no longer than
  # alone (5.2 s, 4.7 s, Dec 13 to 18), and waiting for it held 14 swaps of 81 for 9 to 65 min.
  swap)
    cleared 900 swap-backup.lock "the last swap's backup" || { say "FAILED: the last swap's backup is still running after 15 min"; exit 1; }
    cleared 60 brain-copy.lock "a backup's copy of the brain" || { say "FAILED: a backup's copy of the brain didn't give way in a minute"; exit 1; }
    swap "$2" "$3" "${4:-}"
    ;;
  swap-backup) swap_backup "$2" ;;
  backup-brain) backup_brain "$2" ;;
  # Pinned at once, compressed once the swap lets brain.lock go: the core serves by then.
  backup-brain-low) lk 60 "$S/brain.lock" true || true; background sh "$SELF" backup-brain "$2" ;;
  backed-up)
    lk 900 "$S/swap-backup.lock" true || { say "FAILED: the swap's backup is still running after 15 min"; exit 1; }
    backed_up "$2"
    ;;
  warm) [ ! -f "$S/brain.db" ] || background cat "$S/brain.db" >/dev/null ;;
  settle) settle ;;
  compress) compress ;;
  tidy) tidy; say "tidied: backups $(du -sh "$S/backups" | cut -f1), releases $(du -sh "$S/releases" | cut -f1)" ;;
  # lockf and flock run a program, not a function of this script's: the lock first, then itself at
  # background in it.
  tidy-bg) lk 900 "$S/swap-backup.lock" true && lk 0 "$S/tidy.lock" sh "$SELF" tidy-low ;;
  tidy-low) background sh "$SELF" tidy ;;
  watch) watch "$2" "${3:-}" ;;
  rollback) rollback "$2" "${3:-}" ;;
  app) app "$2" ;;
  app-bg) lk 0 "$S/app.lock" sh "$SELF" app-low "$2" ;;
  app-low) background sh "$SELF" app "$2" ;;
  bundle) bundle "$2" || exit 1 ;;
  notarize) notarize "$2" || exit 1 ;;
  canary) canary "$S/releases/$2" "${3:-}" ;;
  canary-held)
    touch "$S/releases/$2/canary.ran"
    w=$(since "$4")
    [ "${w%.*}" -lt 1 ] || say "waited $w s for a backup to finish"
    canary "$S/releases/$2" "$3"
    ;;
  turns) running_turns ;;
  present) present ;;
  hold) hold "$2" "${3:-/dev/stdout}" ;;
  unit) [ -f "$(unit_file)" ] || core_unit ;;
  units) units ;;
  healthy) healthy "http://127.0.0.1:$PORT" "${2:-60}" ;;
  after) after "$2" "${3:-}" "${4:-}" ;;
  landed) landed "$2" "${3:-}" "${4:-}" ;;
  live) live ;;
  # At background priority, as the clone it replaced was.
  refresh) background sh -c '. "$1"; refresh "$2" "$3"' sh "$(dirname "$SELF")/os.sh" "$2" "$3" ;;
  "") echo "usage: ship.sh <sha> | watch <sha> <prev> | rollback <sha> <prev> | app <sha>" >&2; exit 2 ;;
  *) ship "$1" ;;
esac
