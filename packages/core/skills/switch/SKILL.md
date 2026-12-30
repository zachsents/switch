---
name: switch
description: Changing Switch itself (the core, the agent, the brain, the desktop app in Rust, or the iPhone app) and shipping the change.
---

# Changing Switch

Switch is one repository: the core, the agent, the brain, the gateway and the clients. Change it
when what you need belongs there (a fix in the core, a better context, a client's view); grow a
extension for a new, separate capability (the `extensions` skill). Never work around a gap in Switch with a
extension.

Never stop or restart the core for maintenance, including over ssh. Never run bulk DDL on
the live brain. SQLite index builds hold the writer even in WAL mode. Reuse an existing
index or build a separate lookup in short resumable batches on a worker. Verify concurrent
sends on an isolated copy. Only the deploy swaps releases; recovery is an operator action.

## Make the change

- Read its `CLAUDE.md` and `CONCEPTS.md` first. The code knows no one: nothing about the user,
  their accounts, machines or businesses, which are data.
- Switch's one repository is on GitHub, public: https://github.com/zachsents/switch. Each machine
  keeps a clone of it to make worktrees from, `~/.switch/clone`, never worked in itself.
- Work in a worktree of your own, never in a checkout the user works in, nor the deploy's copy on
  the core machine (`~/.switch/src`):
  `[ -d ~/.switch/clone ] || git clone -q --no-checkout https://github.com/zachsents/switch.git ~/.switch/clone`, then
  `git -C ~/.switch/clone fetch -q origin && git -C ~/.switch/clone worktree add <path> -b <name> origin/main && cd <path> && bun install`.
  `bun install` sets the clone's hooks (`scripts/git-hooks`): every commit is refused when gitleaks
  or the denylist (`~/.switch/denylist`) flags what it adds, its message or its author. Nothing
  private goes in: no machine names, paths of a home folder, people or accounts. Commit as the
  GitHub noreply address (`git config user.email <id>+<login>@users.noreply.github.com` and
  `user.name <login>` in the clone, when it hasn't them). Never skip the hooks (`--no-verify`):
  everything pushed is public at once.
- A core that's stopping ends each request's handler where it is (`stopping.ts`), whatever it waits
  for: a deploy swaps cores many times a day. A handler that does something and then records it runs
  whole (`Effect.uninterruptible`), with nothing in that part that can wait long.
- The desktop app is `apps/desktop` (Rust, gpui and UI SDK for gpui). `PORTING.md` says where each
  part is. Build it with `cargo build` in it (one `CARGO_TARGET_DIR` for every worktree on a Mac,
  debug builds); `sh scripts/bundle.sh` makes the app. A change shared by the desktop and the
  iPhone goes in both.
- The iPhone app in a simulator: `sh scripts/room.sh` before a build, then
  `-destination id=$(sh scripts/simulator.sh up)`, and `sh scripts/simulator.sh down` once done.
  It's the Mac's one simulator, shared by every task: never make one, download or delete an iOS
  runtime, or delete a simulator yourself. It boots only once the Mac has eased (no other heavy
  job, such as a release build; memory not under pressure; swap low); exit 75 means the Mac stayed
  busy: set a script (scripts_set) running `sh scripts/sim-gate.sh 86400`, which ends once the
  Mac eases, and retry when it ends (expect on its end); never retry in a loop. On a Mac, every
  other way to boot one (`simctl boot`, `xcodebuild test`, an old script) is held back the same, and
  a release build waits while it's up.
- A Mac's capacity is decided only by its guards: heavy work queues on `~/.switch/heavy.lock`
  (`/usr/bin/lockf -k ~/.switch/heavy.lock <command>`) and the load gate (`scripts/sim-gate.sh`),
  which wait and retry by themselves. Never hold work for a clearance, a slot or a go-ahead from an
  orchestrator or another task, and never tell a task to: queue on the heavy lock and let it decide.
  Native UI proof can run on hosted GitHub macOS runners instead; a run's end is the event
  `run.ended` (`payload.run`, `payload.conclusion`): expect on it, never watch it.
- A replay or an eval of a check runs on what the check runs on live, and never by default on the AI
  gateway, which bills each call: the code's `codex` profile puts gates and triage there. Give it
  the Claude subscription's `Models` instead (`subscriptionModels(model, budgetUsd, ledger)`,
  `packages/migrate/src/subscription.ts`), keep answers by input so a rerun asks only what changed,
  and read a sample of 30 before the whole set. Only the decision model itself needs the gateway.
- `bun run check` (denylist, UI copy, lint, format) and `bun run typecheck` after edits.
- UI copy is labels, data and a one- or two-word placeholder; `ui-captions` fails on the rest.
  Its allowlist (`scripts/ui-captions.allow`) is for real information only, such as a permission
  that's off.

## Ship it

Land on main → checks → deploy → canary → automatic rollback. No pull requests or trains.

1. Commit, both checks clean.
2. `sh scripts/land.sh` from your worktree: it merges main in (a conflict stops it: settle it
   keeping both sides, commit, run it again), pushes your commits to `land/<branch>` on GitHub,
   waits for the GitHub checks there (`leaks`: gitleaks and the denylist over every commit;
   `check`: the `bun run check` a deploy runs; a few minutes), and once both pass pushes them to
   main. A failure is `[land] REFUSED` with the failing log: fix and land again, never around it.
   Main takes nothing else (the repository's ruleset): never push to it any other way.
3. The core's machine reads main every 20 s and deploys it: checks, compiles, signs, runs a canary,
   holds for a gap between the user's turns, swaps and watches; a failing canary rolls back. A
   landing during a deploy ships right after it, with any others. It's live once a
   `deploy.landed` event names your commit (or main past it), or on the core machine
   `readlink ~/.switch/current` ends in it and its `deploy.log` says `<sha> live`. If the canary
   failed, fix forward. Every machine's host takes the live release itself as it links to the new
   core. The desktop app ships in its own lane after the core: built on GitHub's Macs
   (`.github/workflows/desktop.yml`), signed, notarized and published to its feed
   (`deploy.app_published`), and each Mac's app updates itself when it won't interrupt.
4. Remove your worktree (`git worktree remove <path>`) and its branch. Its
   `node_modules` and build output (several GB once the desktop is built) stay on the disk
   otherwise; on a laptop, dozens of finished worktrees fill it within days.
