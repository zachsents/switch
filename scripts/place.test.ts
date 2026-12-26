// Dec 25 20:39: `place` removed a release's zip, then wrote the notarized one under its name for 3 s,
// while a host was fetching it. What's in place stays whole until the new one is.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

const place = (from: string, into: string) =>
  Bun.spawn(["sh", "-c", '. "$1"; place "$2" "$3"', "sh", `${import.meta.dir}/os.sh`, from, into], {
    stdout: "ignore",
    stderr: "inherit",
  })

test("a file placed over another takes its name whole, and a folder over a folder", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "place-"))
  dirs.push(dir)
  const into = path.join(dir, "release")
  mkdirSync(into)
  const from = path.join(dir, "host.zip")
  const at = path.join(into, "host.zip")
  // Over a second at the 40 MB/s it writes on Linux.
  const size = 64 * 1024 * 1024
  writeFileSync(at, "old")
  writeFileSync(from, new Uint8Array(size))
  const placing = place(from, into)
  const seen = new Set<number>()
  while (placing.exitCode === null) {
    seen.add(existsSync(at) ? Bun.file(at).size : -1)
    // oxlint-disable-next-line no-await-in-loop -- looks while it's placed
    await Bun.sleep(2)
  }
  expect(placing.exitCode).toBe(0)
  expect([...seen].filter((n) => n !== 3 && n !== size)).toEqual([])
  expect(readFileSync(at).byteLength).toBe(size)
  expect(existsSync(from)).toBe(false)

  const folder = path.join(dir, "runtime")
  mkdirSync(folder)
  mkdirSync(path.join(into, "runtime"))
  writeFileSync(path.join(folder, "new"), "n")
  writeFileSync(path.join(into, "runtime", "stale"), "s")
  expect(await place(folder, into).exited).toBe(0)
  expect(readFileSync(path.join(into, "runtime", "new"), "utf-8")).toBe("n")
  expect(existsSync(path.join(into, "runtime", "stale"))).toBe(false)
})
