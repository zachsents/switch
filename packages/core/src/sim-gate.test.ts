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

test("a Mac's turns boot a simulator only once it has eased", () => {
  const guard = guardOf(path.join(dir, "host"), ["always-on"], "darwin")
  expect(guard).toBeDefined()
  const bin = guard?.bin ?? ""

  load("{ 280.0 310.5 250.2 }")
  for (const argv of [
    ["xcrun", "simctl", "boot", "DOWN-1"],
    ["xcrun", "simctl", "bootstatus", "DOWN-1", "-b"],
    [
      "xcodebuild",
      "test-without-building",
      "-xctestrun",
      "x.xctestrun",
      "-destination",
      "id=DOWN-1",
    ],
    ["xcrun", "xcodebuild", "test", "-destination", "platform=iOS Simulator,name=iPhone 17 Pro"],
  ]) {
    const out = run(bin, argv)
    expect(out.code).toBe(75)
    expect(out.ran).toBe(false)
    expect(out.stderr).toContain("too busy")
  }

  // What boots nothing, or the simulator already up, runs while it's busy.
  for (const argv of [
    ["xcrun", "simctl", "list", "devices"],
    ["xcrun", "simctl", "shutdown", "DOWN-1"],
    ["xcodebuild", "build", "-destination", "generic/platform=iOS Simulator"],
    ["xcodebuild", "test-without-building", "-xctestrun", "x.xctestrun", "-destination", "id=UP-1"],
    ["xcodebuild", "test", "-destination", "platform=macOS"],
  ]) {
    const out = run(bin, argv)
    expect(out.code).toBe(0)
    expect(out.ran).toBe(true)
  }

  load("{ 6.0 8.0 9.0 }")
  const out = run(bin, ["xcrun", "simctl", "boot", "DOWN-1"])
  expect(out.code).toBe(0)
  expect(out.ran).toBe(true)
})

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

test("Spotlight reindexing holds a boot back even at a low load", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  indexing(`" 95.0 /usr/libexec/mds_stores" " 60.0 /usr/libexec/mediaanalysisd"`)
  load("{ 6.0 8.0 9.0 }")
  expect(run(bin, ["xcrun", "simctl", "boot", "DOWN-1"]).code).toBe(75)
  indexing(`" 1.0 /usr/libexec/mds_stores"`)
})

test("another heavy job, too much in use or swap holds a boot back", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  load("{ 6.0 8.0 9.0 }")
  const boot = () => run(bin, ["xcrun", "simctl", "boot", "DOWN-1"])
  for (const job of [
    "/Users/u/.rustup/toolchains/x/bin/cargo build --release",
    "/Users/u/.rustup/toolchains/x/bin/rustc --crate-name app src/main.rs -C opt-level=3 -C codegen-units=16",
    "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -scheme App build",
    "/Applications/Blender.app/Contents/MacOS/Blender -b scene.blend -a",
  ]) {
    procs(`  101 /usr/libexec/mds_stores\n  202 ${job}\n`)
    const out = boot()
    expect(out.code).toBe(75)
    expect(out.ran).toBe(false)
    expect(out.stderr).toContain("heavy:")
  }

  // A debug build, or a shell naming one, is no heavy job.
  procs(
    "  101 /usr/libexec/mds_stores\n  202 /Users/u/.cargo/bin/rustc --crate-name app -C opt-level=0\n  303 /bin/sh /x/bin/xcodebuild test\n",
  )
  expect(boot().code).toBe(0)

  // 10 GB in use on 16 still takes an 8 GB simulator (macOS compresses and reclaims); 15 doesn't.
  writeFileSync(path.join(dir, "used"), String(524_288))
  expect(boot().code).toBe(0)
  writeFileSync(path.join(dir, "used"), String(851_968))
  expect(boot().code).toBe(75)
  rmSync(path.join(dir, "used"))

  // Swap at 4 GB or more holds it back, in M or G.
  for (const [swap, code] of [
    ["3900.00M", 0],
    ["4200.00M", 75],
    ["4.50G", 75],
  ] as const) {
    writeFileSync(path.join(dir, "swap"), swap)
    const out = boot()
    expect(out.code).toBe(code)
    if (code === 75) {
      expect(out.stderr).toContain("swap at 4 GB")
    }
  }
  rmSync(path.join(dir, "swap"))
  procs("  101 /usr/libexec/mds_stores\n")
})

test("a turn's release build waits while a simulator is up", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  fake("cargo", `echo "cargo $*" >> "${ran}"`)
  const cargo = (argv: readonly string[]) => {
    rmSync(ran, { force: true })
    const out = Bun.spawnSync(["cargo", ...argv], {
      env: { PATH: `${bin}:${fakes}:/usr/bin:/bin`, SWITCH_HEAVY_WAIT: "0" },
    })
    return { code: out.exitCode, ran: Bun.file(ran).size > 0 }
  }
  procs("  101 /usr/libexec/mds_stores\n  404 /Library/Developer/CoreSimulator/x/launchd_sim\n")
  expect(cargo(["build", "--release"])).toEqual({ code: 75, ran: false })
  expect(cargo(["build", "--profile", "release"])).toEqual({ code: 75, ran: false })
  expect(cargo(["build"])).toEqual({ code: 0, ran: true })
  expect(cargo(["clean", "--release"])).toEqual({ code: 0, ran: true })

  procs("  101 /usr/libexec/mds_stores\n")
  expect(cargo(["build", "--release"])).toEqual({ code: 0, ran: true })
})

test("only Macs get it", () => {
  // Linux gets only what refuses a delete of the home folder (wipe-guard.test.ts).
  const linux = guardOf(path.join(dir, "linux"), ["always-on"], "linux")?.bin ?? ""
  expect(existsSync(path.join(linux, "rm"))).toBe(true)
  expect(existsSync(path.join(linux, "xcrun"))).toBe(false)
})

// Dec 10: the Mac mini's agents' iPhone builds and the printers' slices overlapped into 1-minute
// loads of 75-138. A build runs as a heavy job: one at a time, the next queued, never refused.
test("two builds run one after the other, the second queued; a query runs at once", async () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  const switchDir = path.join(dir, "heavy-switch")
  mkdirSync(switchDir, { recursive: true })
  load("{ 6.0 8.0 9.0 }")
  procs("  101 /usr/libexec/mds_stores\n")
  const spans = path.join(dir, "spans")
  rmSync(spans, { force: true })
  // A build that notes when it starts and ends, and whether it runs inside the heavy slot.
  fake(
    "xcodebuild",
    `case "$1" in -version) echo "Xcode 26"; exit 0 ;; esac
echo "start $1 $(date +%s.%N 2> /dev/null || date +%s) \${SWITCH_HEAVY_HELD:-}" >> "${spans}"
sleep 1
echo "end $1 $(date +%s.%N 2> /dev/null || date +%s)" >> "${spans}"`,
  )
  const env = { PATH: `${bin}:${fakes}:/usr/bin:/bin`, SWITCH_DIR: switchDir }
  const first = Bun.spawn(["xcodebuild", "build", "-scheme", "A"], { env, stderr: "pipe" })
  await Bun.sleep(300)
  const second = Bun.spawn(["xcodebuild", "build", "-scheme", "B"], { env, stderr: "pipe" })
  await Bun.sleep(200)
  // While both are in, a query doesn't wait.
  const started = Date.now()
  const query = Bun.spawnSync(["xcodebuild", "-version"], { env })
  expect(query.exitCode).toBe(0)
  expect(Date.now() - started).toBeLessThan(700)
  expect([await first.exited, await second.exited]).toEqual([0, 0])
  const waited = await new Response(second.stderr).text()
  expect(waited).toContain("waits its turn")
  const rows = readFileSync(spans, "utf-8").trim().split("\n")
  expect(rows.map((r) => r.split(" ").slice(0, 2).join(" "))).toEqual([
    "start build",
    "end build",
    "start build",
    "end build",
  ])
  expect(rows[0]?.split(" ")[3]).toBe("1")
  fake("xcodebuild", `echo "xcodebuild $*" >> "${ran}"`)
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
