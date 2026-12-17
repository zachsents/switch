#!/bin/sh
# A machine's own stores, to the core's machine, whose backups carry them from there (encrypted, and
# pulled by the second copy): what its extensions keep (their homes and databases), the secrets
# store, its logins' credentials, its config. Dec 7: a cleanup
# wiped most of the Mac mini's home folder. The core's backups held nothing of the mini's own
# ~/.switch (a business's orders, quotes and labels, contacts, the reader's documents, the deploy's
# repository), and the mini's own backup image, last made Nov 30, had its passphrase in the login
# Keychain the wipe took.
#   host-backup.sh install <core ssh target> <machine>  once, here: an hourly launchd job on a Mac,
#                                                        a systemd timer as this user on Linux
#   host-backup.sh <core ssh target> <machine>           a push, to <core>:~/.switch/hosts/<machine>
#   host-backup.sh restore <core ssh target> <machine>   puts it back into ~/.switch, on a new machine
#                                                        before its host first starts
# Left out: what a deploy or a host rebuilds (releases, checkouts, builds, each extension's pkg), the
# core's things (the brain, blobs), Claude Code's session files (the brain keeps every exchange),
# folders that say they're caches (CACHEDIR.TAG). Every SQLite file goes as a consistent copy. Once
# a push is through it says so there (hosts/<machine>/.pushed); the core's backups fail, a surprise
# for its agent, once one is two days old.
set -eu
S=${SWITCH_DIR:-$HOME/.switch}
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ssh="ssh -o BatchMode=yes -o ConnectTimeout=20"

if [ "${1:-}" = install ]; then
  core=${2:?usage: host-backup.sh install <core ssh target> <machine>}
  name=${3:?usage: host-backup.sh install <core ssh target> <machine>}
  # launchd may not run a script off another disk: it runs this one's copy in ~/.switch.
  cp "$0" "$S/host-backup.sh"
  if [ "$(uname -s)" = Darwin ]; then
    plist=$HOME/Library/LaunchAgents/ax.switch.host-backup.plist
    mkdir -p "$HOME/Library/Logs/switch"
    cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>ax.switch.host-backup</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>$S/host-backup.sh</string><string>$core</string><string>$name</string></array>
<key>StartInterval</key><integer>3600</integer>
<key>RunAtLoad</key><true/>
<key>ProcessType</key><string>Background</string>
<key>LowPriorityIO</key><true/>
<key>Nice</key><integer>10</integer>
<key>StandardOutPath</key><string>$HOME/Library/Logs/switch/host-backup.log</string>
<key>StandardErrorPath</key><string>$HOME/Library/Logs/switch/host-backup.log</string>
</dict></plist>
EOF
    launchctl bootout "gui/$(id -u)/ax.switch.host-backup" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
  else
    mkdir -p "$HOME/.config/systemd/user"
    cat >"$HOME/.config/systemd/user/switch-host-backup.service" <<EOF
[Unit]
Description=Push this machine's Switch stores to the core's machine

[Service]
Type=oneshot
Nice=19
IOSchedulingClass=idle
ExecStart=/bin/sh $S/host-backup.sh $core $name
EOF
    cat >"$HOME/.config/systemd/user/switch-host-backup.timer" <<'EOF'
[Unit]
Description=Push this machine's Switch stores hourly

[Timer]
OnCalendar=hourly
RandomizedDelaySec=300
Persistent=true

[Install]
WantedBy=timers.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now switch-host-backup.timer
  fi
  exit 0
fi

if [ "${1:-}" = restore ]; then
  core=${2:?usage: host-backup.sh restore <core ssh target> <machine>}
  name=${3:?usage: host-backup.sh restore <core ssh target> <machine>}
  mkdir -p "$S"
  # Nothing here is deleted: what's put back joins what a fresh install made.
  rsync -a --exclude /.pushed -e "$ssh" "$core:.switch/hosts/$name/" "$S/"
  echo "Restored $name's stores into $S from $core"
  exit 0
fi

core=${1:?usage: host-backup.sh <core ssh target> <machine>}
name=${2:?usage: host-backup.sh <core ssh target> <machine>}
say() { echo "[host-backup $(date '+%F %T')] $*"; }
case $name in */* | .* | "") say "FAILED: no such machine name: $name"; exit 1 ;; esac
dest=.switch/hosts/$name
work=$(mktemp -d "${TMPDIR:-/tmp}/switch-host-backup.XXXXXX")
trap 'rm -rf "$work"' EXIT

# Folders never walked: what's rebuilt, the core's own, and session files.
prune() {
  find "$S" \( -path "$S/releases" -o -path "$S/current" -o -path "$S/previous" -o -path "$S/src" \
    -o -path "$S/release-src" -o -path "$S/release-out" -o -path "$S/gpui-src" -o -path "$S/clone" \
    -o -path "$S/gpui-target" -o -path "$S/gpui-target.local" -o -path "$S/gpui-build" \
    -o -path "$S/extension-src" -o -path "$S/host/bundles" \
    -o -path "$S/backups" -o -path "$S/canary" -o -path "$S/canary-brain" \
    -o -path "$S/updates-gpui" \
    -o -path "$S/updates-gpui.old" -o -path "$S/iphone-builds" -o -path "$S/preview" \
    -o -path "$S/procs" -o -path "$S/fetch" -o -path "$S/blobs" -o -path "$S/host-targets" \
    -o -path "$S/simulator" -o -path "$S/shots" -o -path "$S/extensions/*/pkg" \
    -o -path "$S/accounts/*/*/projects" -o -path "$S/logins/*/*/projects" -o -name node_modules \) -prune "$@"
}
cat >"$work/exclude" <<'EOF'
/releases/
/current
/previous
/src/
/release-src/
/clone/
/release-out/
/gpui-src/
/gpui-target/
/gpui-target.local/
/gpui-build/
/extension-src/
/host/bundles/
/backups/
/canary/
/canary-brain/
/updates-gpui/
/updates-gpui.old/
/iphone-builds/
/preview/
/procs/
/fetch/
/blobs/
/host-targets/
/simulator/
/shots/
/extensions/*/pkg/
/accounts/*/*/projects/
/logins/*/*/projects/
node_modules/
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
# Each folder that says it's a cache, as a pattern that matches only it.
prune -o -type f -name CACHEDIR.TAG -print |
  while read -r tag; do
    rel=${tag#"$S"}
    printf '%s/\n' "$(dirname "$rel")" | sed 's/[][*?]/\\&/g'
  done >>"$work/exclude"

# Paced: the push shares the link to the core's machine with the host's own (a Mac on Wi-Fi, its
# cameras' frames through it). Dec 16 21:05 a push of 600 MB (two retired releases' bundles and the
# desktop's build, rebuilt and now left out above) beside the hourly pull of the backups held every
# answer the core waited on from that Mac 3 to 7 s: Contacts' past its 5 s, turns' folders.
pace=--bwlimit=${SWITCH_BACKUP_KBPS:-2048}

t0=$(date +%s)
$ssh "$core" "mkdir -p '$dest'" || { say "FAILED: can't reach $core"; exit 1; }
# The files; what's excluded stays there (no --delete-excluded), the databases below among it.
rsync -a "$pace" --delete --exclude-from="$work/exclude" -e "$ssh" "$S/" "$core:$dest/" ||
  { say "FAILED: the files didn't reach $core"; exit 1; }
# Each database as a consistent copy, at its own path; unchanged ones aren't sent again (-c), so the
# core's snapshots link them.
mkdir -p "$work/db"
prune -o -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) -print |
  while read -r db; do
    rel=${db#"$S"/}
    [ "$rel" != brain.db ] || continue
    [ -s "$db" ] || continue
    mkdir -p "$work/db/$(dirname "$rel")"
    sqlite3 "$db" ".backup '$work/db/$rel'" 2>/dev/null || say "skipped $rel: it didn't copy"
  done
rsync -a -c "$pace" -e "$ssh" "$work/db/" "$core:$dest/" || { say "FAILED: the databases didn't reach $core"; exit 1; }
$ssh "$core" "date +%s > '$dest/.pushed'"
say "pushed to $core:$dest in $(($(date +%s) - t0)) s"
