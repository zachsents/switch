# Deploy

Switch as a service: the core on an always-on machine, a host on each workstation reporting to it.
Names in `<angle brackets>` come from local config, never this repo.

| Where | What | Unit | Lives in |
| --- | --- | --- | --- |
| server | the core, port 4871, its own host inside | `ax.switch.core` | `/Applications/Switch Host.app`, `~/.switch` |
| server | both desktop apps' update feeds: HTTPS on the tailnet, ports 8443 and 8446 (Tailscale Serve), to 127.0.0.1:4880 and 4881 | `ax.switch.updates`, `ax.switch.updates-gpui` | `~/.switch/updates`, `~/.switch/updates-gpui` |
| workstation | the extension host, reporting to the server | `ax.switch.host` | `/Applications/Switch Host.app` |
| workstation | the desktop app, as `<appId>` | — | `/Applications/Switchboard.app` |

The core can run on a Linux machine instead (an always-on box that does nothing else). deploy.json's
`core` names it by ssh target (`user@host`) on the Macs; then:

| Where | What | Unit | Lives in |
| --- | --- | --- | --- |
| core machine (Linux) | the core, port 4871, its own host inside | `switch-core.service` (systemd, as the user; linger on) | `~/.switch/current/switch`, `~/.switch` |
| core machine | both update feeds, ports 8443 and 8446 (Tailscale Serve) | `switch-updates.service`, `switch-updates-gpui.service` | `~/.switch/updates`, `~/.switch/updates-gpui` |
| core machine | providers' webhooks: `/in` alone, public on port 10000 (Tailscale Funnel, `tailscale funnel --bg --https=10000 --set-path=/in http://127.0.0.1:<pages port>/in`), its address as config.json's `hooks.url` | tailscaled | — |
| core machine | the repository, the deploys: checks, every host's build, signing and notarizing, the desktop app's lane | — | `~/.switch/repo.git`, `~/.switch/releases` |
| build Macs | the desktop app compiled for its lane (`scripts/build-mac.sh`) | — | `~/.switch/gpui-build`, `~/.switch/gpui-target` |
| server (Mac) | the old address, forwarded to the core machine (scripts/forward.ts), a host | `ax.switch.forward` | — |

Deploys run where the core runs, and need no other machine: a landing anywhere is pushed to its
`~/.switch/repo.git` (scripts/deploy.sh), and its `ship.sh` checks, builds every host's target there
(a Mac's too: Bun compiles it), signs and notarizes the Macs' bundle with rcodesign, runs the canary,
the swap and the watch. Only the desktop app needs a Mac to compile it (Rust and Swift on Xcode's
tools): its lane, after the core's, sends the source to the first of deploy.json's `builders` that
answers (ssh names, in order; this machine when none is named and it's a Mac), and signs, notarizes
and publishes what comes back. With no build Mac reachable the core still ships; the desktop app's
feed waits for the next landing. Logs: `~/.local/state/switch/logs` on Linux, `~/Library/Logs/switch`
on a Mac. On Linux, connections' secrets are files in `~/.switch/keychain` (0600, 0700) instead of the
Keychain, and the core's gateway key is `~/.switch/core.env` (0600). The core machine provides
`no-turns` in its config.json, so turns stay on the Macs, its logins lent to them. Its backups are
plain snapshots in `<backups>/snapshots` beside an encrypted restic repository,
`<backups>/switch.restic` (passphrase `~/.config/switch/backup.pass`; keep a copy off the box), which
the server pulls onto its backup disk (`backup-pull.sh install <user@core>`, a launchd job on a
Mac), and `restore.sh` reads either. It needs sqlite3, zstd, rsync, restic, ImageMagick, bun,
rcodesign, and `sudo tailscale set --operator=$USER`.

Signing (scripts/sign.sh): rcodesign ([apple-codesign](https://github.com/indygreg/apple-platform-rs),
its Linux or Mac binary in `~/.local/bin`) and, in `~/.switch/keychain/signing` (0600, carried by
the core's backups), `developer-id.p12` (the Developer ID Application identity alone, its password in
`developer-id.pass`) and `notary.json` (the App Store Connect API key,
`rcodesign encode-app-store-connect-api-key -o notary.json <issuer> <key id> <AuthKey .p8>`). Hosts
check a Mac bundle against its team, so it's always the same Developer ID. To put the identity on a
new machine, from a Mac that has it: `security export -k <keychain> -t identities -f pkcs12` to a p12,
then keep only the Developer ID's certificate and key in it (openssl, `-certpbe PBE-SHA1-3DES
-keypbe PBE-SHA1-3DES -macalg sha1`, which rcodesign reads). A build Mac: Rust and Xcode's tools,
then once, on it, `sh scripts/build-mac.sh install <user@core>` (the core's build key let in to that
alone).

`~/.switch/deploy.json` on the core's machine holds the instance: `hostId`, `appId`, `builders`,
`backups` (a folder on the backup disk) and `backupsSize` (the backup image's cap, default `40g`);
on a Mac core, `server` (its ssh and tailnet name) too. On a workstation it holds `server`, and `core`
when the core runs on another machine.

Backups: every store (the brain, blobs, extensions' folders, every other database, `logins/`, the
keys and the config) goes to an encrypted image, `<backups>/switch.sparsebundle`,
after each deploy (with the brain from before its migration) and nightly at 3:30, as a snapshot in
which an unchanged file is a hard link to the last one. The image's passphrase is in
the login keychain (`ax.switch.backup`); keep a copy off the server. A second machine keeps a copy of
the image, still encrypted: `scripts/backup-pull.sh install <server>` there pulls it hourly with a
key the server's `authorized_keys` limits to `backup.sh serve`. A failure is a surprise for the agent. To put
one back: `sh scripts/restore.sh <new folder> [snapshot]`, which checks what it restored and starts
a canary core on it (see its header).

Deploys: `bun run deploy` on a workstation, or the hook when main moves
(`ln -s ../../scripts/hook.sh .git/hooks/reference-transaction`), which pushes main to the core
machine's repo.git. A main that diverged from it (tasks land on both) is merged with the core's
there and then, the merge pushed and this main moved to it; only one that conflicts is refused, said
in the log: merge the core's main in. A main behind the core's follows it. Main never takes a commit that fails
the checks a deploy runs: as it's about to move, on a workstation or on the core's machine (a push),
`scripts/land-check.sh` runs `bun run check` on the commit and the hook refuses it if they fail. Each host takes the core's release itself as it links (CONCEPTS: Loop);
`scripts/install-host.sh` puts a first one on a machine.

A deploy holds, after its canary, while the person is using Switch (`ship.sh present`: they wrote in
the last 15 min, or wrote in the last 2 h and a space turn of theirs runs or a Mac sees them at it;
a Mac's input alone never holds, since automation's keys count there too). A ship that has begun
always finishes (live, or failed): landings meanwhile wait, and the newest of them ships right after
it, all at once (`ship.sh` next_round). A held one goes once they're away, or 4 h after the oldest
landing waiting. To ship one now:
`[urgent]` in a commit's subject or a `Deploy: urgent` trailer, or `touch ~/.switch/ship-now` on the
core's machine. Why each held and went is its deploy.landed record's `held`.

Releases (the dmg anyone can download, and the feed its copies update from): on a Mac that can sign
(Signing, above), `sh apps/desktop-gpui/scripts/release.sh <version>` (like `0.1.0`) builds main as Switch.app with
the core inside, signs, notarizes, signs `update.json` with `updateKey`, publishes the commit and
puts all three on GitHub Releases of `releasesRepo` as the latest.

## A machine lost

Every machine but the core's is an appendage: the brain, blobs, connections and the core's backups
are on the core's machine. What only an appendage holds, its own stores (its extensions' homes and
databases, the secrets store, a server's repository, its logins' credentials, its config), it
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
A vault on a Mac keeps its key in that Mac's login Keychain, which no backup carries: escrow it. A build Mac needs only Rust,
Xcode's tools and `build-mac.sh install` again: no Developer ID, which lives on the core's machine
(Signing).

## Rollback

A bad Switch deploy is rolled back by the watch on its own. By hand:
`ssh <core machine> sh ~/.switch/current/ship.sh rollback <live sha> <earlier sha>`. A brain to go back
to: `~/.switch/backups/<time>-<sha>.db.zst`, one per deploy (the last 2 kept), restored with the core stopped, decompressed straight into place (never a clone of a copy: the brain's first write while a clone of it lives holds the file for seconds):
`launchctl bootout gui/$(id -u)/ax.switch.core; zstd -d -f <backup> -o ~/.switch/brain.db; rm -f ~/.switch/brain.db-wal ~/.switch/brain.db-shm; launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ax.switch.core.plist`.
