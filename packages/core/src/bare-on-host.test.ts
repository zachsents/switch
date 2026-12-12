// A bare `switch` on a machine that's a host of a core elsewhere starts no core of its own: Dec 11,
// one run there by hand started a core on the host's folder, whose host half took the extensions
// over and deleted each one's package from under the live runs.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const home = mkdtempSync(path.join(tmpdir(), "bare-on-host-"))
const dir = path.join(home, ".switch")
mkdirSync(dir)
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

test("a bare switch on a host of another core refuses, touching nothing", async () => {
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ core: "http://127.0.0.1:9" }))
  const p = Bun.spawn([process.execPath, path.join(import.meta.dir, "main.ts")], {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      SWITCH_DIR: dir,
      SWITCH_PORT: String(40_000 + Math.floor(Math.random() * 20_000)),
    },
    stdout: "ignore",
    stderr: "pipe",
  })
  const ended = await Promise.race([
    p.exited,
    Bun.sleep(20_000).then(() => {
      p.kill()
      return "still running"
    }),
  ])
  const said = await new Response(p.stderr).text()
  expect(ended).toBe(2)
  expect(said).toContain("is a host of http://127.0.0.1:9")
  expect(existsSync(path.join(dir, "brain.db"))).toBe(false)
  // Nothing of a core or a host: no brain, no host's records, no extensions' folders.
  expect(readdirSync(dir)).toEqual(["config.json"])
}, 30_000)
