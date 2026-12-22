// The hourly backups between a host's Mac and the core's machine share the one link the host's own
// traffic takes to the core. Dec 16 21:05 a push of 600 MB (two retired releases' bundles and the
// desktop's build, all rebuilt) beside the pull of a deploy's backup (770 MB) held every answer
// from that Mac 3 to 7 s: two Contacts lookups past their 5 s and three slow turn starts. Both
// scripts run here against stand-ins for ssh, rsync and sqlite3, which note what they're asked.
import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

/** A home whose ~/.local/bin (first on both scripts' PATH) has the stand-ins. */
const home = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "backup-pace-"))
  dirs.push(dir)
  const bin = path.join(dir, ".local", "bin")
  mkdirSync(bin, { recursive: true })
  const calls = path.join(dir, "calls")
  const shim = (name: string, body: string) => {
    const file = path.join(bin, name)
    writeFileSync(file, `#!/bin/sh\n${body}\n`)
    chmodSync(file, 0o755)
  }
  // rsync keeps a copy of each exclude file it's given, which the push removes once done.
  shim(
    "rsync",
    `echo "rsync $*" >>"${calls}"
for a in "$@"; do case $a in --exclude-from=*) cp "\${a#--exclude-from=}" "${dir}/exclude" ;; esac; done
exit 0`,
  )
  shim("ssh", `echo "ssh $*" >>"${calls}"; exit 0`)
  shim("sqlite3", `exit 0`)
  return { dir, bin, calls: () => readFileSync(calls, "utf-8").trim().split("\n") }
}

const run = (script: string, args: string[], env: Record<string, string>) =>
  Bun.spawnSync(["sh", path.join(import.meta.dir, script), ...args], {
    env: { ...process.env, ...env },
  })

test("a host's push leaves out the bundles and builds a deploy makes again, and is paced", () => {
  const h = home()
  const s = path.join(h.dir, "switch")
  for (const d of [
    "host/bundles/retired/abc",
    "release-src/apps",
    "extensions/contacts",
    "host/kept",
  ]) {
    mkdirSync(path.join(s, d), { recursive: true })
  }
  const r = run("host-backup.sh", ["core", "mini"], { HOME: h.dir, SWITCH_DIR: s })
  expect(r.stderr.toString()).toBe("")
  expect(r.exitCode).toBe(0)
  const exclude = readFileSync(path.join(h.dir, "exclude"), "utf-8").split("\n")
  expect(exclude).toContain("/host/bundles/")
  expect(exclude).toContain("/release-src/")
  // What an extension keeps still goes.
  expect(exclude.some((e) => e.startsWith("/extensions/contacts") || e === "/host/")).toBe(false)
  const rsyncs = h.calls().filter((c) => c.startsWith("rsync"))
  expect(rsyncs).toHaveLength(2)
  for (const c of rsyncs) {
    expect(c).toContain("--bwlimit=2048")
  }
})

test("the pull of the backups is paced", () => {
  const h = home()
  const to = path.join(h.dir, "pulled")
  mkdirSync(to)
  const r = run("backup-pull.sh", ["core", to], {
    HOME: h.dir,
    PATH: `${h.bin}:${process.env.PATH ?? ""}`,
  })
  expect(r.exitCode).toBe(0)
  const rsyncs = h.calls().filter((c) => c.startsWith("rsync"))
  expect(rsyncs.length).toBeGreaterThan(0)
  for (const c of rsyncs) {
    expect(c).toContain("--bwlimit=2048")
  }
})

// A snapshot's copy of ~/.switch on the core's machine shares the disk the core's brain writes wait
// on, and ionice holds nothing back under mq-deadline: Dec 19 10:34 to 10:44 a deploy's snapshot
// copied 5.8 GB of new blobs flat out and the core's thread stalled 1 to 7.7 s, over and over.
// The copy's rsync line, and the pace it's given, run as backup.sh has them.
test("a snapshot's copy of the files takes the backup's pace when it has one", () => {
  const text = readFileSync(path.join(import.meta.dir, "backup.sh"), "utf-8")
  const start = text.indexOf("pace=''")
  const copy = text.slice(start, text.indexOf("\n", text.indexOf('"$new/files/"', start)))
  expect(start).toBeGreaterThan(0)
  expect(copy).toContain("rsync -rlptgoH $pace ")
  const h = home()
  const asked = (env: Record<string, string>) => {
    rmSync(path.join(h.dir, "calls"), { force: true })
    const script = `set -eu
PATH=${h.bin}:$PATH
S=${h.dir}/switch new=${h.dir}/new work=${h.dir} link=''
${copy}`
    const r = Bun.spawnSync(["sh", "-c", script], { env: { PATH: process.env.PATH ?? "", ...env } })
    expect(r.stderr.toString()).toBe("")
    return h.calls().filter((c) => c.startsWith("rsync"))
  }
  const paced = asked({ SWITCH_BACKUP_MIB: "16" })
  expect(paced).toHaveLength(1)
  expect(paced[0]).toContain("--bwlimit=16384")
  expect(asked({})[0]).not.toContain("--bwlimit")
})
