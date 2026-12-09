// simulator.sh's watcher rule: when a booted simulator is shut down for loading the Mac. Dec 9 on a
// 10-core Mac mini: a flat "load5 over 20" stopped a lone boot at load5 23 with memory calm; a fixed
// 3-min grace stopped one 188 s in, at load5 23.94 and still falling 0.75 every 10 s from the boot
// itself (memory back to 49% free, swap flat). So the grace lasts until the boot's own load has
// passed (load5 back under 2 per core), 6 min at most; then 2 per core holds.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const verdict = (
  since: number,
  settled: 0 | 1,
  load1: number,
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
      ...[since, settled, load1, load5, level, swap, swap0, cores].map(String),
    ],
    { encoding: "utf-8" },
  ).stdout

test("a boot's own load rides out its grace until load5 is back under 2 per core", () => {
  // Dec 9's boot: peak 33.6, then 23.94 at 188 s, falling.
  expect(verdict(62, 0, 33.6, 33.6, 1, 1207, 1207)).toBe("")
  expect(verdict(188, 0, 23.94, 23.94, 1, 1352, 1207)).toBe("")
  expect(verdict(50, 0, 26, 26, 2, 2368, 2368)).toBe("")
  expect(verdict(240, 0, 19.8, 19.8, 1, 1352, 1207)).toBe("settled")
})

// Dec 9, 04:54: a warm boot finished while load5 still lagged at about 15 (load1 already far over),
// its grace was taken as over, and load5 rose to 26 on the boot alone: stopped as if by the work.
test("a boot that has only begun isn't settled: load5 lags, the 1-minute load shows it", () => {
  expect(verdict(25, 0, 70, 15, 1, 1343, 1343)).toBe("")
  expect(verdict(45, 0, 8, 6, 1, 1343, 1343)).toBe("")
  expect(verdict(60, 0, 8, 6, 1, 1343, 1343)).toBe("settled")
  expect(verdict(150, 0, 22, 19, 1, 1343, 1343)).toBe("")
})

test("in the grace: load past 3.5 per core, or still over 2 per core at 6 min, stops it", () => {
  expect(verdict(60, 0, 36, 36, 1, 2560, 2560)).toBe("trip 5-minute load 36 over 35 in the boot")
  expect(verdict(360, 0, 21, 21, 1, 2560, 2560)).toBe(
    "trip the boot did not settle in 6 min (5-minute load 21, over 20)",
  )
})

test("critical pressure or swap growth stop it at any time", () => {
  for (const settled of [0, 1] as const) {
    expect(verdict(60, settled, 10, 10, 4, 2560, 2560)).toBe(
      "trip memory pressure level 4 (critical)",
    )
    expect(verdict(60, settled, 10, 10, 1, 3200, 2560)).toBe("trip swap grew 640 MB since the boot")
  }
})

test("after the grace, load5 over 2 per core or pressure past normal stops it", () => {
  expect(verdict(200, 1, 21, 21, 1, 2560, 2560)).toBe("trip 5-minute load 21 over 20")
  expect(verdict(200, 1, 5, 5, 2, 2560, 2560)).toBe("trip memory pressure level 2")
  expect(verdict(600, 1, 20, 20, 1, 2560, 2560)).toBe("")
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
  vm.loadavg) l=$(cat "${root}/load5" 2> /dev/null || echo 12.0); echo "{ $l $l 9.0 }" ;;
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

test.skipIf(!existsSync("/usr/bin/python3"))(
  "the watcher waits out a boot's own load, then holds 2 per core",
  () => {
    rmSync(path.join(sim, "tripped"), { force: true })
    const now = Math.floor(Date.now() / 1000)
    const boot = (text: string) => {
      writeFileSync(path.join(sim, "boot"), text)
    }
    const load = (l: string) => {
      writeFileSync(path.join(root, "load5"), l)
    }
    // 188 s in at load5 23.94, still falling: no trip (the fixed 3-min grace tripped here).
    boot(`${now - 188} 2368`)
    load("23.94")
    expect(tick("Booted")).toMatchObject({ code: 0, shut: false })
    // Back under 20: its grace ends.
    load("19.5")
    expect(tick("Booted")).toMatchObject({ code: 0, shut: false })
    expect(readFileSync(path.join(sim, "boot"), "utf-8").trim().split(" ")).toHaveLength(3)
    // After it, over 20 stops it.
    load("21.0")
    const out = tick("Booted")
    expect(out).toMatchObject({ code: 0, shut: true })
    expect(out.log).toContain("5-minute load 21.0 over 20")
    // A boot still over 20 at 6 min stops at the cap.
    rmSync(path.join(sim, "tripped"), { force: true })
    boot(`${now - 370} 2368`)
    load("24.0")
    expect(tick("Booted").log).toContain("the boot did not settle in 6 min")
    rmSync(path.join(root, "load5"), { force: true })
  },
)
