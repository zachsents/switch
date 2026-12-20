// On a Mac that isn't the user's laptop, every agent turn's `xcrun` and `xcodebuild` hold a
// simulator's boot back while the Mac is busy, so no script (an old checkout's, a harness's) boots
// one on top of a reindex; what boots nothing, or a simulator already up, runs as ever.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { guardOf } from "./guard.ts"

const dir = mkdtempSync(path.join(tmpdir(), "sim-gate-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

// What the gate reads (sysctl, ps) and the real xcrun and xcodebuild, as fakes: each real one
// notes its call in `ran`.
const fakes = path.join(dir, "fakes")
const ran = path.join(dir, "ran")
mkdirSync(fakes)
const fake = (name: string, body: string) => {
  writeFileSync(path.join(fakes, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}
fake(
  "sysctl",
  `case "$2" in
  hw.logicalcpu) echo 10 ;;
  hw.memsize) echo 17179869184 ;;
  kern.memorystatus_vm_pressure_level) echo 1 ;;
  vm.swapusage) echo "total = 3072.00M  used = $(cat "${dir}/swap" 2> /dev/null || echo 1887.19M)  free = 1184.81M  (encrypted)" ;;
  vm.loadavg) cat "${dir}/load" ;;
esac`,
)
// ps: the CPU of what indexes, every process's command line (\`procs\`), or each one's executable.
const procs = (text: string) => {
  writeFileSync(path.join(dir, "procs"), text)
}
procs("  101 /usr/libexec/mds_stores\n")
const indexing = (text: string) => {
  fake(
    "ps",
    `case "$*" in
  *args=*) cat "${dir}/procs" ;;
  *%cpu=*) printf '%s\\n' ${text} ;;
  *) awk '{ print $2 }' "${dir}/procs" ;;
esac`,
  )
}
indexing(`" 1.0 /usr/libexec/mds_stores"`)
// vm_stat: 16 KB pages; 6 GB in use unless \`used\` says otherwise (in pages).
fake(
  "vm_stat",
  `echo "Mach Virtual Memory Statistics: (page size of 16384 bytes)"
echo "Swapouts:                                          0."
echo "Pages purgeable:                                    0."
echo "Pages wired down:                              131072."
echo "Anonymous pages:                        $(cat "${dir}/used" 2> /dev/null || echo 262144)."
echo "Pages occupied by compressor:                       0."`,
)
fake(
  "xcrun",
  `if [ "$1 $2 $3 $4" = "simctl list devices booted" ]; then echo "    Switch shared (UP-1) (Booted)"; exit 0; fi
echo "xcrun $*" >> "${ran}"`,
)
fake("xcodebuild", `echo "xcodebuild $*" >> "${ran}"`)

const load = (text: string) => {
  writeFileSync(path.join(dir, "load"), text)
}

const run = (bin: string, argv: readonly string[], env: Record<string, string> = {}) => {
  rmSync(ran, { force: true })
  const out = Bun.spawnSync([...argv], {
    env: { PATH: `${bin}:${fakes}:/usr/bin:/bin`, ...env },
  })
  const file = Bun.file(ran)
  return { code: out.exitCode, stderr: out.stderr.toString(), ran: file.size > 0 }
}

// Dec 9: the shared simulator was shut down for overloading a Mac mini (its watcher's trip), and a
// harness's next 8 walks each booted it again with xcodebuild, at load up to 94 for 26 min.
test("after a trip, a script's xcodebuild doesn't boot the simulator again, even on a calm Mac", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  const switchDir = path.join(dir, "switch")
  mkdirSync(path.join(switchDir, "simulator"), { recursive: true })
  writeFileSync(
    path.join(switchDir, "simulator", "tripped"),
    "2026-12-09 03:30:00 memory pressure level 2\n",
  )
  load("{ 6.0 8.0 9.0 }")
  const walk = [
    "xcodebuild",
    "test-without-building",
    "-xctestrun",
    "x.xctestrun",
    "-destination",
    "id=DOWN-1",
  ]
  const out = run(bin, walk, { SWITCH_DIR: switchDir })
  expect(out.code).toBe(75)
  expect(out.ran).toBe(false)
  expect(out.stderr).toContain("shut down for overloading this Mac (memory pressure level 2)")
  // One already up runs; once simulator.sh up boots it again (the trip cleared), walks run.
  expect(run(bin, [...walk.slice(0, -1), "id=UP-1"], { SWITCH_DIR: switchDir }).code).toBe(0)
  rmSync(path.join(switchDir, "simulator", "tripped"))
  expect(run(bin, walk, { SWITCH_DIR: switchDir }).code).toBe(0)
})

// Dec 10: the lock's look (is it held?) deleted the lock file after, and two builds started together
// each locked a file of their own. Six jobs started at once still run one at a time.
test("jobs started at once never overlap", async () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  const switchDir = path.join(dir, "heavy-race")
  mkdirSync(switchDir, { recursive: true })
  const spans = path.join(dir, "race-spans")
  rmSync(spans, { force: true })
  const job = `echo "+ $(perl -MTime::HiRes=time -e 'printf "%.3f", time')" >> '${spans}'; perl -e 'select(undef, undef, undef, 0.3)'; echo "- $(perl -MTime::HiRes=time -e 'printf "%.3f", time')" >> '${spans}'`
  const env = { PATH: `${bin}:${fakes}:/usr/bin:/bin`, SWITCH_DIR: switchDir }
  const exits: Promise<number>[] = []
  for (let i = 0; i < 6; i += 1) {
    const proc = Bun.spawn([path.join(bin, "heavy"), "/bin/sh", "-c", job], {
      env,
      stderr: "ignore",
    })
    exits.push(proc.exited)
  }
  expect(await Promise.all(exits)).toEqual([0, 0, 0, 0, 0, 0])
  const marks = readFileSync(spans, "utf-8").trim().split("\n")
  expect(marks.map((m) => m[0]).join("")).toBe("+-+-+-+-+-+-")
})

// Dec 18: a script took the lock with a bare lockf (no SWITCH_HEAVY_HELD) and its xcodebuild queued
// on the same lock under it, for 4 hours. A heavy step under the lock's holder runs at once.
test("a heavy step under a bare holder of the lock runs at once", async () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  const switchDir = path.join(dir, "heavy-nested")
  mkdirSync(switchDir, { recursive: true })
  const lock = path.join(switchDir, "heavy.lock")
  writeFileSync(lock, "")
  const take = existsSync("/usr/bin/lockf") ? ["/usr/bin/lockf", "-k", lock] : ["flock", lock]
  const env = { PATH: `${bin}:${fakes}:/usr/bin:/bin`, SWITCH_DIR: switchDir }
  const proc = Bun.spawn(
    [...take, "/bin/sh", "-c", `'${path.join(bin, "heavy")}' /bin/echo inner`],
    {
      env,
      stdout: "pipe",
      stderr: "ignore",
    },
  )
  const timer = setTimeout(() => {
    proc.kill()
  }, 10_000)
  const code = await proc.exited
  clearTimeout(timer)
  expect(code).toBe(0)
  const out = await new Response(proc.stdout).text()
  expect(out.trim()).toBe("inner")
})

// Dec 15: a caller retrying simulator.sh up in a loop booted a Mac mini 8 times in 6 hours, each
// admitted at 10 of 16 GB in use and tripped on swap 70 s in. Trips in a row hold the next boot.
test("after the shared simulator's boots trip, the gate holds the next one back", () => {
  const gateScript = path.join(import.meta.dir, "..", "..", "..", "scripts", "sim-gate.sh")
  const switchDir = path.join(dir, "switch-trips")
  mkdirSync(path.join(switchDir, "simulator"), { recursive: true })
  const trips = path.join(switchDir, "simulator", "trips")
  const now = Math.floor(Date.now() / 1000)
  load("{ 2.0 2.0 2.0 }")
  procs("  101 /usr/libexec/mds_stores\n")
  // 10 GB in use: a boot fits only by reclaiming a couple of GB.
  writeFileSync(path.join(dir, "used"), String(655_360 - 131_072))
  const gateRun = () => run(fakes, ["sh", gateScript, "0"], { SWITCH_DIR: switchDir })
  expect(gateRun().code).toBe(0)
  // Two trips in a row, the last 90 min ago: two hours' hold.
  writeFileSync(trips, `2 ${now - 5400} load\n`)
  const held = gateRun()
  expect(held.code).toBe(75)
  expect(held.stderr).toContain(
    "last 2 boot(s) in a row tripped its watcher, so none for another 30 min",
  )
  // Its hold over, a load trip admits it again; a memory trip doesn't, with nothing to reclaim.
  writeFileSync(trips, `1 ${now - 4000} load\n`)
  expect(gateRun().code).toBe(0)
  writeFileSync(trips, `1 ${now - 4000} memory\n`)
  const memory = gateRun()
  expect(memory.code).toBe(75)
  expect(memory.stderr).toContain("none to reclaim after a memory trip")
  // A desktop build's check isn't a boot: the simulator's trips don't hold it.
  expect(
    run(fakes, ["sh", gateScript, "0"], { SWITCH_DIR: switchDir, SWITCH_GATE_BUILD: "1" }).code,
  ).toBe(0)
  rmSync(path.join(dir, "used"))
})
