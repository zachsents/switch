// On a Mac that isn't the user's laptop, every agent turn's `xcrun` and `xcodebuild` hold a
// simulator's boot back while the Mac is busy, so no script (an old checkout's, a harness's) boots
// one on top of a reindex; what boots nothing, or a simulator already up, runs as ever.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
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
  kern.memorystatus_vm_pressure_level) echo 1 ;;
  vm.loadavg) cat "${dir}/load" ;;
esac`,
)
fake("ps", `echo " 1.0 /usr/libexec/mds_stores"`)
fake(
  "xcrun",
  `if [ "$1 $2 $3 $4" = "simctl list devices booted" ]; then echo "    Switch shared (UP-1) (Booted)"; exit 0; fi
echo "xcrun $*" >> "${ran}"`,
)
fake("xcodebuild", `echo "xcodebuild $*" >> "${ran}"`)

const load = (text: string) => {
  writeFileSync(path.join(dir, "load"), text)
}

const run = (bin: string, argv: readonly string[]) => {
  rmSync(ran, { force: true })
  const out = Bun.spawnSync([...argv], {
    env: { PATH: `${bin}:${fakes}:/usr/bin:/bin` },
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

test("Spotlight reindexing holds a boot back even at a low load", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on"], "darwin")?.bin ?? ""
  fake("ps", `echo " 95.0 /usr/libexec/mds_stores"; echo " 60.0 /usr/libexec/mediaanalysisd"`)
  load("{ 6.0 8.0 9.0 }")
  expect(run(bin, ["xcrun", "simctl", "boot", "DOWN-1"]).code).toBe(75)
})

test("only Macs get it", () => {
  expect(guardOf(path.join(dir, "linux"), ["always-on"], "linux")).toBeUndefined()
})
