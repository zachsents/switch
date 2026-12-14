// Over ssh on a machine that only serves (the core's), an agent's heavy work is refused by any
// name ssh reaches it by, and the off-machine backup's pull still passes, only its own two
// commands: on Dec 13 a hand-made guard refused the pull's timestamp, two hourly pulls failed, and
// in two days the backup check would have failed too.
import { afterAll, expect, test } from "bun:test"
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { hostOf } from "switch-ext-kit/laptop"

import { guardHook, standIn } from "./guard.ts"
import { serviceRefusal, servicesOf, sshRefusal } from "./service.ts"

const dir = mkdtempSync(path.join(tmpdir(), "service-guard-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const services = servicesOf([
  { id: "core-box", provides: ["linux", "service-only", "ssh:100.64.0.9", "ssh:core.tail.ts.net"] },
  { id: "worker", provides: ["macos", "always-on"] },
])

test("a machine that only serves is known by its name and its aliases, an address whole", () => {
  expect(services).toEqual(["core-box", "100.64.0.9", "core.tail.ts.net"])
  expect(hostOf("me@100.64.0.9:/home/me")).toBe("100.64.0.9")
  expect(hostOf("me@box.lan:22")).toBe("box")
})

test("the backup pull's timestamp and its read of the backups pass", () => {
  for (const args of [
    ["-o", "BatchMode=yes", "me@core-box", "date +%s > ~/.switch/backup-pulled"],
    ["-o", "BatchMode=yes", "100.64.0.9", "date +%s > ~/.switch/backup-pulled"],
    [
      "-o",
      "BatchMode=yes",
      "-l",
      "me",
      "core-box",
      "flock -w 3600 /home/me/.switch/backup.lock rsync",
      "--server",
      "--sender",
      "-logDtpre.iLsfxCIvu",
      "--timeout=3900",
      ".",
      "/home/me/backups/switch.restic/",
    ],
    ["core-box", "rsync", "--server", "--sender", "-logDtpre.iLsfxCIvu", ".", "/home/me/backups/"],
  ]) {
    expect({ args, why: sshRefusal(args, services) }).toEqual({ args, why: null })
  }
})

test("an agent's backup, restore, stop or copy over ssh to it is still refused", () => {
  for (const args of [
    ["core-box", "sh ~/switch/scripts/backup.sh"],
    ["-o", "BatchMode=yes", "me@100.64.0.9", "restic restore latest --target /tmp/x"],
    ["core.tail.ts.net", "systemctl --user restart switch-core"],
    ["core-box", "date +%s > ~/.switch/backup-pulled; systemctl --user stop switch-core"],
    ["core-box", "rsync", "--server", "-logDtpre.iLsfxCIvu", ".", "/home/me/backups/"],
    ["core-box", "rsync", "--server", "--sender", "--remove-source-files", ".", "/home/me/x/"],
    ["core-box", "cargo build --release"],
  ]) {
    expect({ args, refused: sshRefusal(args, services) !== null }).toEqual({ args, refused: true })
  }
  for (const command of [
    "ssh core-box 'cd ~/backups && restic restore latest --target /tmp/r'",
    "ssh me@100.64.0.9 'sh ~/switch/scripts/backup.sh'",
    "rsync -a core.tail.ts.net:/home/me/backups/ /tmp/b/",
    "ssh core-box 'date +%s > ~/.switch/backup-pulled'",
  ]) {
    expect({ command, refused: serviceRefusal(command, services) !== null }).toEqual({
      command,
      refused: true,
    })
  }
})

test("light commands there, and heavy ones on other machines, run", () => {
  expect(sshRefusal(["core-box", "uptime"], services)).toBeNull()
  expect(sshRefusal(["worker", "cargo build"], services)).toBeNull()
  expect(serviceRefusal("ssh core-box 'journalctl --user -n 50'", services)).toBeNull()
  expect(serviceRefusal("ssh worker 'restic restore latest'", services)).toBeNull()
  expect(serviceRefusal("ssh core-box 'restic restore latest'", [])).toBeNull()
})

test("the hook is told them, and the ssh stand-in takes the place of a hand-made guard", () => {
  const hook = guardHook("switch guard --allow=x", ["worker"], ["laptop"], services)
  expect(hook.hooks[0]?.command).toEndWith("'--services=core-box,100.64.0.9,core.tail.ts.net'")
  const bin = path.join(dir, "bin")
  mkdirSync(bin, { recursive: true })
  const made = path.join(dir, "hand-made-ssh")
  writeFileSync(made, "#!/bin/sh\nexit 2\n", { mode: 0o755 })
  symlinkSync(made, path.join(bin, "ssh"))
  standIn(bin, "ssh")
  expect(lstatSync(path.join(bin, "ssh")).isSymbolicLink()).toBe(false)
  expect(readFileSync(path.join(bin, "ssh"), "utf-8")).toContain('[ -z "$SWITCH_SERVICES" ]')
  expect(readFileSync(made, "utf-8")).toBe("#!/bin/sh\nexit 2\n")
})
