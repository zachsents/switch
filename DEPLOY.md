# Deploy

Switch as a service: the core on an always-on machine, a host on each workstation reporting to it.
Names in `<angle brackets>` come from local config, never this repo.

| Where | What | Unit | Lives in |
| --- | --- | --- | --- |
| server | the core, port 4871, its own host inside | `ax.switch.core` | `/Applications/Switch Host.app`, `~/.switch` |
| server | the desktop app's update feed: HTTPS on the tailnet, port 8446 (Tailscale Serve), to 127.0.0.1:4881 | `ax.switch.updates-gpui` | `~/.switch/updates-gpui` |
| workstation | the extension host, reporting to the server | `ax.switch.host` | `/Applications/Switch Host.app` |
| workstation | the desktop app, as `<appId>` | — | `/Applications/Switchboard.app` |

The core can run on a Linux machine instead (an always-on box that does nothing else). deploy.json's
`core` names it by ssh target (`user@host`) on the Macs; then:

| Where | What | Unit | Lives in |
| --- | --- | --- | --- |
| core machine (Linux) | the core, port 4871, its own host inside | `switch-core.service` (systemd, as the user; linger on) | `~/.switch/current/switch`, `~/.switch` |
| core machine | the update feed, port 8446 (Tailscale Serve) | `switch-updates-gpui.service` | `~/.switch/updates-gpui` |
| core machine | the deploy's watch on main, every 20 s (`deploy.sh poll`) | `switch-deploy-watch.timer` (`ax.switch.deploy-watch` on a Mac) | — |
| core machine | providers' webhooks: `/in` alone, public on port 10000 (Tailscale Funnel, `tailscale funnel --bg --https=10000 --set-path=/in http://127.0.0.1:<pages port>/in`), its address as config.json's `hooks.url` | tailscaled | — |
| core machine | the deploys: checks, every host's build, signing and notarizing, the desktop app's lane | — | `~/.switch/src` (its clone of the repository), `~/.switch/releases` |
| GitHub | the desktop app compiled for its lane, on a hosted Mac (`.github/workflows/desktop.yml`) | — | the run's artifact, for a day |
| server (Mac) | the old address, forwarded to the core machine (scripts/forward.ts), a host | `ax.switch.forward` | — |

The repository is GitHub's, the only one (deploy.json's `repo`): changes land on its main, and
deploys run where the core runs and need no other machine: its watch reads main every 20 s and
deploys it as it moves (scripts/deploy.sh, in `~/.switch/src`, the deploy's own clone), and `ship.sh` checks, builds every host's target there
(a Mac's too: Bun compiles it), signs and notarizes the Macs' bundle with rcodesign, runs the canary,
the swap and the watch. Only the desktop app needs a Mac to compile it (Rust and Swift on Xcode's
tools), and that's GitHub's: a standard hosted runner, free for a public repository. The ship begins
the build as it begins (`scripts/hosted-app.sh`: a run of the commit, given nothing else), and the
app's lane, after the core's, takes what it made, checks its SHA-256 and its commit, and names,
signs, notarizes and publishes it. The core hears the run's end from GitHub (a webhook the lane gives
the repository, to `/in/_core`; without `hooks.url` the lane looks every 10 min). A build that fails
is an error naming its run; the feed waits for the next landing. Logs: `~/.local/state/switch/logs` on Linux, `~/Library/Logs/switch`
on a Mac. On Linux, connections' secrets are files in `~/.switch/keychain` (0600, 0700) instead of the
Keychain, and the core's gateway key is `~/.switch/core.env` (0600). The core machine provides
`no-turns` in its config.json, so turns stay on the Macs, its logins lent to them; it runs only
the core's own completions (triage, gates), two at a time. Its backups are
plain snapshots in `<backups>/snapshots` beside an encrypted restic repository,
`<backups>/switch.restic` (passphrase `~/.config/switch/backup.pass`; keep a copy off the box), which
the server pulls onto its backup disk (`backup-pull.sh install <user@core>`, a launchd job on a
Mac), and `restore.sh` reads either. It needs sqlite3, zstd, rsync, restic, ImageMagick, bun,
rcodesign, gh (signed in as one who can run the repository's workflows and set its webhooks), and
`sudo tailscale set --operator=$USER`.

Signing (scripts/sign.sh): rcodesign ([apple-codesign](https://github.com/indygreg/apple-platform-rs),
its Linux or Mac binary in `~/.local/bin`) and, in `~/.switch/keychain/signing` (0600, carried by
the core's backups), `developer-id.p12` (the Developer ID Application identity alone, its password in
`developer-id.pass`) and `notary.json` (the App Store Connect API key,
`rcodesign encode-app-store-connect-api-key -o notary.json <issuer> <key id> <AuthKey .p8>`). Hosts
check a Mac bundle against its team, so it's always the same Developer ID. To put the identity on a
new machine, from a Mac that has it: `security export -k <keychain> -t identities -f pkcs12` to a p12,
then keep only the Developer ID's certificate and key in it (openssl, `-certpbe PBE-SHA1-3DES
-keypbe PBE-SHA1-3DES -macalg sha1`, which rcodesign reads).

`~/.switch/deploy.json` on the core's machine holds the instance: `repo` (the repository's https
URL, which deploys fetch), `hostId`, `appId`, `backups` (a folder on the backup disk) and `backupsSize` (the backup image's cap, default `40g`).
On a workstation it holds `server`, and `core`
when the core runs on another machine.

Backups: every store (the brain, blobs, extensions' folders, every other database, `logins/`, the
keys and the config) goes to an encrypted image, `<backups>/switch.sparsebundle`,
after each deploy (with the brain from before its migration) and nightly at 3:30, as a snapshot in
which an unchanged file is a hard link to the last one. No deploy waits for a snapshot: a swap needs
only that nothing holds the brain, so it waits for the last swap's own backup, before it looks for a
gap between turns, and a nightly copying the live brain gives way to it, then takes that swap's
backup instead. A nightly lost with a core that restarted is run by the next. The image's passphrase is in
the login keychain (`ax.switch.backup`); keep a copy off the server. A second machine keeps a copy of
the image, still encrypted: `scripts/backup-pull.sh install <server>` there pulls it hourly with a
key the server's `authorized_keys` limits to `backup.sh serve`. A failure is a surprise for the agent. To put
one back: `sh scripts/restore.sh <new folder> [snapshot]`, which checks what it restored and starts
a canary core on it (see its header).

Landing: `sh scripts/land.sh` (`bun run land`) from a worktree of a clone of the repository merges
main in, pushes the commits to `land/<branch>` where the GitHub checks run
(`.github/workflows/check.yml`: `leaks`, gitleaks and the denylist over every commit, its message
and author; `check`, the `bun run check` a deploy runs), and once both pass, pushes them to main.
The repository's ruleset has main take only a commit whose two checks passed, never a force push
or a deletion, so a commit that skipped the hooks below still can't reach main. Every clone's
`bun install` points git at `scripts/git-hooks` (core.hooksPath): `pre-commit` runs gitleaks and the
denylist on what's staged, `commit-msg` the denylist on the message and its author
(`scripts/leaks.sh`; gitleaks must be installed). The denylist is `~/.switch/denylist` on each
machine and the repository's `DENYLIST` secret for the check; commit as your GitHub noreply
address. The core's machine deploys main as it moves; each host takes the core's release itself as
it links (CONCEPTS: Loop); `scripts/install-host.sh` puts a first one on a machine.

A deploy holds, after its canary, for a gap between the person's turns (`ship.sh` between_turns:
none of their space turns running and nothing they wrote in the last 45 s), never for them to go
quiet, and at most 15 min; then it goes, the turns still running paused and carried on by the new
core. A ship that has begun always finishes (live, or failed): landings meanwhile wait, and the
newest of them ships right after it, all at once (`ship.sh` next_round). To ship one now:
`[urgent]` in a commit's subject or a `Deploy: urgent` trailer, or `touch ~/.switch/ship-now` on the
core's machine. Why each held and went is its deploy.landed record's `held`.

Releases (the dmg anyone can download, and the feed its copies update from): on a Mac that can sign
(Signing, above), `sh apps/desktop/scripts/release.sh <version>` (like `0.1.0`) builds main as Switch.app with
the core inside (from `~/.switch/release-src`, its clone of `repo`), signs, notarizes, signs
`update.json` with `updateKey`, and puts all three on GitHub Releases of `releasesRepo` as the
latest, tagged on the commit.

## A machine lost

Every machine but the core's is an appendage: the brain, blobs, connections and the core's backups
are on the core's machine. What only an appendage holds, its own stores (its extensions' homes and
databases, the secrets store, its logins' credentials, its config), it
pushes there hourly: `scripts/host-backup.sh install <user@core> <machine>`, once, on it (a launchd
job, or a systemd timer), into the core's `~/.switch/hosts/<machine>`, which the core's backups
carry; they fail once a push is two days old. Turns that land on a machine that lost its agent
program or its own login carry on on another, and it's held out until it's back.

To rebuild one: `scripts/install-host.sh <ssh name> <core url> <provides>`; on it, with its host
stopped, `sh scripts/host-backup.sh restore <user@core> <machine>`, then its `install`; then what
lives in its macOS account rather than `~/.switch`, by hand there: the permissions in
PERMISSIONS.md, Claude Code's own login (`claude auth login`), Chrome signed in to sync (passwords
come back; the browser extension's `sign_in` signs sites in again from them) with Switch's
extension on, Messages signed in for texts, the desktop app paired again (its credential is in
the Keychain), and any other agent CLI's own login.

The secrets vault lives on the core's machine, beside the brain: its store (`~/.switch/secrets`), its
key (`key.json` there, 0600) and its escrow (`escrow.json`) go in the core's backups. Its key is
also escrowed to the user's recovery password in their own password manager
(extensions/secrets/README.md), so a backup without it, or one whose key file is gone, still opens.
The core's machine lost: restore its backup (scripts/restore.sh, from the second copy's pulled
`switch.restic`, its passphrase from `~/.config/switch/backup.pass`, kept on the server too);
the vault comes back with it. A store back without its key: pipe the recovery password to
`bun src/main.ts recover` in the secrets extension's folder, with `SWITCH_SECRETS_DIR` its store.
A vault on a Mac keeps its key in that Mac's login Keychain, which no backup carries: escrow it.

## Rollback

A bad Switch deploy is rolled back by the watch on its own. By hand:
`ssh <core machine> sh ~/.switch/current/ship.sh rollback <live sha> <earlier sha>`. A brain to go back
to: `~/.switch/backups/<time>-<sha>.db.zst`, one per deploy (the last 2 kept), restored with the core stopped, decompressed straight into place (never a clone of a copy: the brain's first write while a clone of it lives holds the file for seconds):
`launchctl bootout gui/$(id -u)/ax.switch.core; zstd -d -f <backup> -o ~/.switch/brain.db; rm -f ~/.switch/brain.db-wal ~/.switch/brain.db-shm; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ax.switch.core.plist`.

### Linux connection columns

An opt-in offline change, only after the reader is live. Keep the existing encrypted
backup passphrase separately, off the machine. Use a completed, tested snapshot with
the same grants. Under ship.lock, backup.lock and brain.lock, taken in that order (a
running backup may wait for brain.lock), with the core stopped,
run `bun scripts/connection-store.ts upgrade <absolute core dir> <absolute backup.pass path> <absolute snapshot dir>`
and then `verify` with the same paths. The command takes paths only. It checks every
source byte against the snapshot, imports only the connections service in one FULL
transaction, verifies through the recovery envelope and retires verified originals.
Other services, signing files, platform keys and provider sessions stay put.

Repeat upgrade after interruption. Before commit, abort can discard the pending key
with the originals intact. After commit roll back only to a release with this reader:
use the same encrypted rows so refreshed grants and revocations survive. Never pair an
older brain with a new keychain. Take and test a fresh encrypted backup. The live key
is excluded; restore.sh uses Bun and the original backup.pass (RESTIC_PASSWORD_FILE)
to unwrap it and authenticate every row. Rewrap before changing the backup password.

Linux deploys capture the connection service at the stopped checkpoint, not from
the later running core. The private sibling `<brain>.connections` holds legacy
files or the recovery envelope, never the raw key. It expires with its deploy
copy. Compression and validation hash the existing paced streams. A deploy
snapshot's `connections` manifest entry binds the service fingerprint and
compressed brain checksum. Use the same SWITCH_KEYCHAIN on deploy and restore.
Restore the complete snapshot into an empty directory, not the brain alone.
A pre-conversion pair is for offline recovery checks, not a code rollback.

For Linux, request the offline step in a forward deploy with a private (0600)
`~/.switch/seal-connections` file. Write three newline-terminated lines: the
full minimum compatible release commit (reader and paired backups), the
effective SWITCH_KEYCHAIN service, and the absolute tested snapshot directory.
Only arm after verifying recovery. The deploy takes backup.lock before pausing
turns and holds it through startup. It compares the frozen fingerprint and all originals,
runs upgrade and verify without IP sockets, and consumes the request on success.
Rollback never converts or restores credentials. Review any refusal before retry.
