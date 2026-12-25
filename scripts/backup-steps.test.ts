// backup.sh runs under `set -eu`: its step logging crashed the Dec 13 23:44 run ("1: parameter not
// set") when the closing call, with no name, read $1. This runs the script's own step helpers (the
// block between the "Each step logged" comment and gb()) the way the script does, one call per step
// as it has them and the closing one.
import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const text = readFileSync(path.join(import.meta.dir, "backup.sh"), "utf-8")
const start = text.indexOf("step_at=$t0")
const end = text.indexOf("\ngb()")
const helpers = text.slice(start, end)

const run = (calls: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "backup-steps-"))
  try {
    const script = `set -eu
LOGS=${dir}
say() { echo "[backup] $*" >>"$LOGS/backup.log"; }
t0=$(date +%s)
${helpers}
${calls}
`
    const result = Bun.spawnSync(["sh", "-c", script])
    let log = ""
    try {
      log = readFileSync(path.join(dir, "backup.log"), "utf-8")
    } catch {
      log = ""
    }
    return { code: result.exitCode, err: result.stderr.toString(), log }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The calls as backup.sh makes them: each step by name, then the closing one before the summary
const calls = (closing: string) =>
  `step measure\nstep copy-files\nstep upload\n${closing}\necho finished`

test("the steps and the closing call run under set -eu, each logged", () => {
  const { code, err, log } = run(calls("step_end"))
  expect(err).toBe("")
  expect(code).toBe(0)
  expect(log).toMatch(/step setup done in \d+ s, measure starts/u)
  expect(log).toMatch(/step measure done in \d+ s, copy-files starts/u)
  expect(log).toMatch(/step upload done in \d+ s\n/u)
})

test("backup.sh closes its steps with step_end, never a bare step", () => {
  expect(text).toMatch(/^step_end$/mu)
  expect(text).not.toMatch(/^step$/mu)
})

test("a step with no name is refused loudly, not logged as a blank", () => {
  const { code, err } = run("step")
  expect(code).not.toBe(0)
  expect(err).toContain("step takes the name")
})
