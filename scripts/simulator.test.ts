// simulator.sh's watcher: Dec 9 on a 10-core Mac mini, after the watcher shut the simulator down for
// overloading the Mac, a harness's walks booted it again with xcodebuild, 8 times over 26 min at load
// up to 94: the watcher had ended with the trip, and nothing but simulator.sh's own boot went past
// the gate. It now keeps watching after a trip and shuts a boot past the gate down.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// The watcher's tick on a Mac stood in for: xcrun (the device list, and shutdown noted in `ran`),
// sysctl and ps.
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
  },
)
