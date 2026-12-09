// simulator.sh's watcher rule: when a booted simulator is shut down for loading the Mac. A boot
// alone took a 10-core Mac mini's 5-minute load to 23 with memory calm, and was stopped under a
// flat "load5 over 20" before any test ran; a run on top of a boot at load5 34 with swap growing
// starved it. So the boot's first 3 min ride out load to 3.5 per core, and only then 2 per core holds.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const verdict = (
  since: number,
  load5: number,
  level: number,
  swap: number,
  swap0: number,
  cores = 10,
) =>
  spawnSync(
    "sh",
    [
      path.join(import.meta.dir, "simulator.sh"),
      "verdict",
      ...[since, load5, level, swap, swap0, cores].map(String),
    ],
    {
      encoding: "utf-8",
    },
  ).stdout

test("a boot's own load, memory calm, rides out its first 3 min", () => {
  expect(verdict(27, 23, 1, 2560, 2560)).toBe("")
  expect(verdict(120, 35, 1, 2800, 2560)).toBe("")
})

// Dec 9: a lone boot took the mini to pressure "warn" (level 2) 50 s in, with 76% free and swap flat.
test("in the first 3 min: load past 3.5 per core, critical pressure or swap growing stops it", () => {
  expect(verdict(50, 26, 2, 2368, 2368)).toBe("")
  expect(verdict(60, 36, 1, 2560, 2560)).toContain("5-minute load 36 over 35")
  expect(verdict(60, 10, 4, 2560, 2560)).toContain("memory pressure level 4 (critical)")
  expect(verdict(60, 10, 1, 3200, 2560)).toContain("swap grew 640 MB")
})

test("after 3 min the 2 per core line holds", () => {
  expect(verdict(180, 21, 1, 2560, 2560)).toContain("5-minute load 21 over 20")
  expect(verdict(600, 20, 1, 2560, 2560)).toBe("")
  expect(verdict(600, 5, 4, 2560, 2560)).toContain("memory pressure level 4")
  expect(verdict(180, 5, 2, 2560, 2560)).toContain("memory pressure level 2")
})

// The watcher's tick on a Mac stood in for: xcrun (the device list, and shutdown noted in \`ran\`),
// sysctl and ps. Dec 9: after the watcher shut the simulator down for overloading a Mac mini, a
// harness's walks booted it again with xcodebuild, 8 times over 26 min at load up to 94: the
// watcher had ended with the trip, and nothing but simulator.sh's own boot went past the gate.
const root = mkdtempSync(path.join(tmpdir(), "simulator-test-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})
const fakes = path.join(root, "fakes")
const sim = path.join(root, "switch", "simulator")
const ran = path.join(root, "ran")
mkdirSync(fakes, { recursive: true })
mkdirSync(path.join(sim, "holders"), { recursive: true })
const fake = (name: string, body: string) => {
  writeFileSync(path.join(fakes, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
}
fake(
  "xcrun",
  `case "$*" in
  "simctl list -j devices") printf '{"devices": {"ios": [{"udid": "U-1", "state": "%s", "name": "Switch shared"}]}}' "$(cat "${root}/state")" ;;
  "simctl shutdown U-1") echo shutdown >> "${ran}"; echo Shutdown > "${root}/state" ;;
  *) echo "xcrun $*" >> "${ran}" ;;
esac`,
)
fake(
  "sysctl",
  `case "$2" in
  vm.loadavg) echo "{ 30.0 12.0 9.0 }" ;;
  kern.memorystatus_vm_pressure_level) echo 1 ;;
  vm.swapusage) echo "total = 4096.00M  used = 2368.00M  free = 1728.00M" ;;
  hw.logicalcpu) echo 10 ;;
esac`,
)
// The walk's xcodebuild, naming the device: busy.
fake("ps", `echo "xcodebuild test-without-building -destination id=U-1"`)
const tick = (state: string) => {
  writeFileSync(path.join(root, "state"), state)
  rmSync(ran, { force: true })
  const out = spawnSync("sh", [path.join(import.meta.dir, "simulator.sh"), "tick"], {
    env: {
      PATH: `${fakes}:/usr/bin:/bin`,
      SWITCH_DIR: path.join(root, "switch"),
      SWITCH_SIM_LOCKED: "1",
    },
    encoding: "utf-8",
  })
  return {
    code: out.status,
    shut: existsSync(ran) && readFileSync(ran, "utf-8").includes("shutdown"),
    log: out.stderr,
  }
}

test.skipIf(!existsSync("/usr/bin/python3"))(
  "after a trip the watcher keeps watching and shuts a boot past the gate down",
  () => {
    writeFileSync(path.join(sim, "tripped"), "2026-12-09 03:30:00 memory pressure level 2\n")
    rmSync(path.join(sim, "boot"), { force: true })
    // Shut down by the trip, nothing booted: it keeps watching.
    expect(tick("Shutdown")).toMatchObject({ code: 0, shut: false })
    // A walk's xcodebuild boots it (no simulator.sh up, so no boot record): shut down at once.
    const out = tick("Booted")
    expect(out).toMatchObject({ code: 0, shut: true })
    expect(out.log).toContain(
      "booted outside simulator.sh up after a trip (memory pressure level 2)",
    )
    // Without a trip, a boot outside up is watched as its own: calm, so left running.
    rmSync(path.join(sim, "tripped"))
    expect(tick("Booted")).toMatchObject({ code: 0, shut: false })
    expect(existsSync(path.join(sim, "boot"))).toBe(true)
  },
)
