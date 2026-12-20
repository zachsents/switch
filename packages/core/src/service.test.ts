// Over ssh on a machine that only serves (the core's), an agent's heavy work is refused by any
// name ssh reaches it by, in a session the user started themselves too, and the off-machine
// backup's pull still passes, only from its own host script and only its own two commands: on
// Dec 13 a guard made by hand refused the pull's timestamp, two hourly pulls failed, and in two
// days the backup check would have failed too. Reads there still run.
import { afterAll, expect, test } from "bun:test"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { hostOf } from "switch-ext-kit/laptop"

import {
  guardHook,
  installStandalone,
  machinesFileOf,
  standaloneRefusal,
  standIn,
  withStandalone,
} from "./guard.ts"
import {
  keptOf,
  RECEIPT_REFUSAL,
  STDIN_REFUSAL,
  serviceRefusal,
  servicesOf,
  sshArgvRefusal,
} from "./service.ts"

const dir = mkdtempSync(path.join(tmpdir(), "service-guard-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const machines = [
  { id: "core-box", provides: ["linux", "service-only", "ssh:100.64.0.9", "ssh:core.tail.ts.net"] },
  { id: "their-laptop", provides: ["macos", "personal"] },
  { id: "worker", provides: ["macos", "always-on"] },
]
const services = servicesOf(machines)
const kept = keptOf(machines)
writeFileSync(machinesFileOf(dir), JSON.stringify({ kept, services }))
const standalone = (command: string) =>
  standaloneRefusal(command, ["--standalone", `--machines=${machinesFileOf(dir)}`], { cwd: dir })

// The pull's call as openrsync made it on Dec 13 (`rsync -e 'ssh -o BatchMode=yes'`, through the lock).
const pull = [
  "-o",
  "BatchMode=yes",
  "me@core-box",
  "flock",
  "-w",
  "3600",
  "/home/me/.switch/backup.lock",
  "rsync",
  "--server",
  "--sender",
  "--delete-before",
  "-r",
  "-t",
  "--dirs",
  ".",
  "/home/me/backups/switch.restic/",
]
const receipt = ["-o", "BatchMode=yes", "me@core-box", "date +%s > ~/.switch/backup-pulled"]
const view = ["-o", "BatchMode=yes", "me@core-box", "sh ~/.switch/current/backup.sh view"]
const unview = [
  "-o",
  "BatchMode=yes",
  "me@core-box",
  "sh ~/.switch/current/backup.sh unview /home/me/backups/.pull-20261219131702-4242",
]
const pulling = { SWITCH_SCRIPT: "backup-pull", SWITCH_RUN: "s-1:42" }
const other = { SWITCH_SCRIPT: "sync-notes", SWITCH_RUN: "s-2:43" }

test("a machine that only serves is known by its name and its aliases, an address whole", () => {
  expect(services).toEqual(["core-box", "100.64.0.9", "core.tail.ts.net"])
  expect(kept).toEqual(["core-box", "100.64.0.9", "core.tail.ts.net", "their-laptop"])
  expect(hostOf("me@100.64.0.9:/home/me")).toBe("100.64.0.9")
  expect(hostOf("me@box.lan:22")).toBe("box")
})

test("the backup pull's read and timestamp pass from its own host script, in their shape only", () => {
  expect(sshArgvRefusal(pull, services, pulling)).toBeNull()
  expect(sshArgvRefusal(pull.toSpliced(3, 4), services, pulling)).toBeNull()
  expect(
    sshArgvRefusal(
      pull.with(pull.length - 1, "/home/me/backups/switch.sparsebundle/"),
      services,
      pulling,
    ),
  ).toBeNull()
  expect(sshArgvRefusal(receipt, services, pulling)).toBeNull()
  expect(sshArgvRefusal(view, services, pulling)).toBeNull()
  expect(sshArgvRefusal(unview, services, pulling)).toBeNull()
  expect(
    sshArgvRefusal(
      [
        ...pull.toSpliced(3, 4).slice(0, -1),
        "/home/me/backups/.pull-20261219131702-4242/switch.restic/",
      ],
      services,
      pulling,
    ),
  ).toBeNull()
  for (const args of [
    ["me@core-box", "sh ~/.switch/current/backup.sh view; rm -rf ~/backups"],
    ["me@core-box", "sh ~/.switch/current/backup.sh unview /home/me/backups"],
    ["me@core-box", "sh ~/.switch/current/backup.sh unview /home/me/../../.pull-1-2"],
    ["me@core-box", "sh ~/.switch/current/backup.sh nightly"],
    pull.with(pull.length - 1, "/"),
    pull.with(pull.length - 1, "/home/me/../../etc/switch.restic/"),
    pull.with(pull.length - 1, "/home/me/.ssh/"),
    pull.with(6, "$(touch x)/.switch/backup.lock"),
    pull.toSpliced(-2, 0, "--remove-source-files"),
    pull.with(9, "--receiver"),
    ["me@core-box", "date +%s > ~/.switch/backup-pulled; systemctl --user stop switch-core"],
  ]) {
    expect({ args, refused: sshArgvRefusal(args, services, pulling) !== null }).toEqual({
      args,
      refused: true,
    })
  }
  // Any other script, or one without a run, gets neither.
  for (const env of [other, { SWITCH_SCRIPT: "backup-pull" }, {}]) {
    expect(sshArgvRefusal(view, services, env)).not.toBeNull()
    expect(sshArgvRefusal(pull, services, env)).not.toBeNull()
    expect(sshArgvRefusal(receipt, services, env)).not.toBeNull()
  }
})

test("an agent's backup, restore, stop, copy or fed shell over ssh there is refused", () => {
  for (const args of [
    ["core-box", "sh ~/switch/scripts/backup.sh"],
    ["-o", "BatchMode=yes", "me@100.64.0.9", "restic restore latest --target /tmp/x"],
    ["core.tail.ts.net", "systemctl --user restart switch-core"],
    ["core-box", "rsync", "--server", "-r", "-t", ".", "/home/me/backups/"],
    ["core-box", "cargo build --release"],
    ["core-box", "make -j8"],
    ["core-box", "gzip -d brain.db.gz"],
    ["core-box", "unzip release.zip"],
    ["core-box", "cd ~/switch && ./backup.sh"],
    ["core-box", "./deploy.sh"],
    ["core-box", "bun run scripts/build.ts"],
    ["core-box"],
    ["-T", "core-box", "bash", "-s"],
  ]) {
    expect({ args, refused: sshArgvRefusal(args, services, other) !== null }).toEqual({
      args,
      refused: true,
    })
  }
  for (const command of [
    "ssh core-box 'systemctl --user stop switch-core'",
    "ssh core-box 'cd ~/backups && restic restore latest --target /tmp/r'",
    "ssh me@100.64.0.9 'sh ~/switch/scripts/backup.sh'",
    "ssh core-box 'date +%s > ~/.switch/backup-pulled'",
    "ssh core-box < run.sh",
    "cat run.sh | ssh core-box",
    "ssh core-box bash -s < run.sh",
    "ssh core-box bash -s <<'EOF'\nrestic restore latest\nEOF",
    "ssh core-box 'cd ~/switch && make -j8'",
    "ssh core-box 'gzip -d brain.db.gz'",
    "ssh core-box 'unzip release.zip'",
    "ssh core-box ./backup.sh",
    "ssh core-box 'cd ~/switch && ./deploy.sh'",
    "ssh core-box 'bun run scripts/build.ts'",
  ]) {
    expect({ command, refused: standalone(command) !== null }).toEqual({ command, refused: true })
  }
  expect(serviceRefusal("ssh core-box < run.sh", services)).not.toBeNull()
})

test("reads and light probes there, and heavy work on other machines, run", () => {
  for (const command of [
    "ssh core-box 'cat ~/.switch/backup-pulled'",
    "ssh core-box uptime | grep cargo",
    "ssh core-box 'journalctl -u backup.service -n 50'",
    "ssh core-box 'cargo --version; git status'",
    "ssh core-box 'sqlite3 -readonly ~/.switch/brain.db \"select count(*) from events\"'",
    "ssh core-box 'gzip -l notes.gz; unzip -l a.zip; ls ~/backups'",
    "ssh core-box 'make --version'",
    "ssh core-box bun --version",
    "ssh worker 'restic restore latest'",
    "ssh worker < run.sh",
  ]) {
    expect({ command, why: standalone(command) }).toEqual({ command, why: null })
  }
  for (const args of [
    ["core-box", "uptime"],
    ["core-box", "cat ~/.switch/backup-pulled"],
    ["core-box", "journalctl -u backup.service"],
    ["worker", "cargo build"],
  ]) {
    expect({ args, why: sshArgvRefusal(args, services, other) }).toEqual({ args, why: null })
  }
})

test("the user's asking in the stand-in's environment passes heavy work there, not the rest", () => {
  const write = ["core-box", 'sqlite3 ~/.switch/brain.db "update cards set n = 1 where id = 2"']
  const said = { ...other, PERSON_ASKED: "Scrub it (Dec 19, 18:30)" }
  expect(sshArgvRefusal(write, services, other)).not.toBeNull()
  expect(sshArgvRefusal(write, services, said)).toBeNull()
  expect(
    sshArgvRefusal(["core-box", "restic restore latest --target /tmp/x"], services, said),
  ).toBeNull()
  // Too short to be the user's words, it's no asking.
  for (const PERSON_ASKED of ["", "ok", "   yes   "]) {
    expect(sshArgvRefusal(write, services, { ...other, PERSON_ASKED })).not.toBeNull()
  }
  // A fed shell and the pull's timestamp stay refused, as the hook keeps them.
  expect(sshArgvRefusal(receipt, services, said)).toBe(RECEIPT_REFUSAL)
  expect(sshArgvRefusal(["-T", "core-box", "bash", "-s"], services, said)).toBe(STDIN_REFUSAL)
})

test("the hook and the stand-in are told them, in place of a guard made by hand", () => {
  const hook = guardHook("switch guard --allow=x", ["worker"], kept, services)
  expect(hook.hooks[0]?.command).toEndWith("'--services=core-box,100.64.0.9,core.tail.ts.net'")
  const bin = path.join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const made = path.join(dir, "hand-made-ssh")
  writeFileSync(made, "#!/bin/sh\nexit 2\n", { mode: 0o755 })
  symlinkSync(made, path.join(bin, "ssh"))
  standIn(bin, "ssh", machinesFileOf(dir))
  expect(lstatSync(path.join(bin, "ssh")).isSymbolicLink()).toBe(false)
  expect(readFileSync(path.join(bin, "ssh"), "utf-8")).toContain(machinesFileOf(dir))
  expect(readFileSync(made, "utf-8")).toBe("#!/bin/sh\nexit 2\n")
})

test("the standalone hook goes in the user's settings once, beside what else is there", () => {
  const theirs = { matcher: "Bash", hooks: [{ type: "command", command: "/x/their-hook" }] }
  const first = withStandalone(JSON.stringify({ model: "x", hooks: { PreToolUse: [theirs] } }), dir)
  const settings: unknown = JSON.parse(first ?? "{}")
  expect(settings).toMatchObject({
    model: "x",
    hooks: { PreToolUse: [theirs, { matcher: "Bash", hooks: [{ type: "command" }] }] },
  })
  expect(first).toContain("'--standalone'")
  expect(withStandalone(first, dir)).toBeNull()
  expect(withStandalone("{ not json", dir)).toBeNull()
  // In a group with another hook, only the guard's own is taken out.
  const ourHook = {
    type: "command",
    command: "'/old/switch' 'guard' '--standalone' '--machines=x'",
  }
  const mixed = { matcher: "Bash", hooks: [ourHook, theirs.hooks[0]] }
  const again = withStandalone(JSON.stringify({ hooks: { PreToolUse: [mixed] } }), dir) ?? ""
  const parsed: unknown = JSON.parse(again)
  expect(parsed).toMatchObject({
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [theirs.hooks[0]] }, { matcher: "Bash" }] },
  })
  expect(again).not.toContain("/old/switch")
})

test("installed, the user's settings stay private, and a link to them is left alone", () => {
  const home = path.join(dir, "home")
  const settings = path.join(home, ".claude", "settings.json")
  mkdirSync(path.dirname(settings), { recursive: true })
  writeFileSync(settings, JSON.stringify({ hooks: { PreToolUse: [] } }), { mode: 0o600 })
  expect(installStandalone(dir, home)).toBe(true)
  expect(statSync(settings).mode % 0o1000).toBe(0o600)
  expect(readFileSync(settings, "utf-8")).toContain("'--standalone'")
  expect(installStandalone(dir, home)).toBe(false)
  const linked = path.join(dir, "linked")
  const target = path.join(dir, "dotfiles-settings.json")
  mkdirSync(path.join(linked, ".claude"), { recursive: true })
  writeFileSync(target, "{}")
  symlinkSync(target, path.join(linked, ".claude", "settings.json"))
  expect(installStandalone(dir, linked)).toBe(false)
  expect(lstatSync(path.join(linked, ".claude", "settings.json")).isSymbolicLink()).toBe(true)
  expect(readFileSync(target, "utf-8")).toBe("{}")
})
