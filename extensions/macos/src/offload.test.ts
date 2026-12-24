import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { listed, offload, walk } from "./offload.ts"

const dir = mkdtempSync(path.join(tmpdir(), "offload-"))
afterAll(() => {
  execFileSync("chmod", ["-R", "u+w", dir])
  rmSync(dir, { recursive: true, force: true })
})

const DAY = 86_400_000
/** Forty days on, since a file's ctime can't be set back: what's written now is old by then. */
const now = Date.now() + 40 * DAY

const put = (file: string, text: string, days: number) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  const at = new Date(now - days * DAY)
  utimesSync(file, at, at)
}

describe("offload", () => {
  test("moves entries quiet 14 days, verified, with a manifest line that brings each back", async () => {
    const home = path.join(dir, "home")
    const away = path.join(dir, "away")
    const results = path.join(home, ".switch/extensions/tool/home/fea/results")
    put(path.join(results, "old/a.txt"), "a".repeat(5000), 20)
    put(path.join(results, "old/deep/b with space.txt"), "b", 30)
    put(path.join(results, "mixed/c.txt"), "c", 20)
    put(path.join(results, "mixed/d.txt"), "d", 2)
    put(path.join(results, "lone.vtu"), "v".repeat(100), 40)
    put(path.join(results, "locked/in/g.stl"), "g", 20)
    chmodSync(path.join(results, "locked/in"), 0o555)
    put(path.join(home, ".switch/extensions/tool/home/fea/keep/e.txt"), "e", 40)
    const config = {
      to: away,
      folders: ["~/.switch/extensions/tool/home/*/{results,studies}"],
      minFreeGb: 0,
    }
    const done = await offload(config, { home, machine: "test-mac", now })
    expect(done.failed).toEqual([])
    expect(done.moved.map((m) => path.basename(m.folder)).toSorted()).toEqual([
      "locked",
      "lone.vtu",
      "old",
    ])
    expect(existsSync(path.join(results, "old"))).toBe(false)
    expect(existsSync(path.join(results, "lone.vtu"))).toBe(false)
    expect(existsSync(path.join(results, "locked"))).toBe(false)
    expect(existsSync(path.join(results, "mixed/c.txt"))).toBe(true)
    expect(existsSync(path.join(home, ".switch/extensions/tool/home/fea/keep/e.txt"))).toBe(true)
    const there = path.join(away, ".switch/extensions/tool/home/fea/results")
    expect(readFileSync(path.join(there, "old/deep/b with space.txt"), "utf-8")).toBe("b")
    expect(readFileSync(path.join(there, "lone.vtu"), "utf-8")).toBe("v".repeat(100))

    const lines = readFileSync(path.join(away, "manifest.jsonl"), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { from: string; files: number; bytes: number; restore: string })
    const old = lines.find((l) => l.from.endsWith("/old"))
    expect(old?.from).toBe(`test-mac:${path.join(results, "old")}`)
    expect(old?.files).toBe(2)
    expect(old?.bytes).toBe(5001)
    // Its restore puts it back as it was.
    execFileSync("sh", ["-c", old?.restore ?? "false"])
    expect(walk(path.join(results, "old"))).toMatchObject({ files: 2, bytes: 5001 })

    // Quiet again, it goes beside the copy already there, named for the day.
    const again = await offload(config, { home, machine: "test-mac", now })
    expect(again.failed).toEqual([])
    expect(again.moved[0]?.to).toMatch(/results\/old\.\d{8}$/u)
  })

  test("a job whose task goes on, that's open, or just put there stays", async () => {
    const home = path.join(dir, "home3")
    const jobs = path.join(home, "out")
    const [over, live] = ["task-000000000001", "task-000000000002"]
    const job = (name: string, task: string | null, days: number) => {
      put(path.join(jobs, name, "a.stl"), name, days)
      if (task !== null) {
        put(path.join(jobs, name, ".sb-work"), task, days)
      }
    }
    job("done", over, 5)
    job("running", live, 30)
    job("fresh", over, 2)
    job("unmarked", null, 5)
    job("space", "space:shop", 5)
    job("open", over, 5)
    const config = { to: path.join(dir, "away3"), folders: ["~/out"], quietDays: 3, minFreeGb: 0 }
    const goes = async () => await Promise.resolve(new Set([live]))
    const held = openSync(path.join(jobs, "open/a.stl"), "r")
    const names = (o: Awaited<ReturnType<typeof offload>>) =>
      o.moved.map((m) => path.basename(m.folder))
    // Nothing is old enough by its ctime yet, whatever its files' mtimes say.
    utimesSync(path.join(jobs, "done/a.stl"), new Date(0), new Date(0))
    expect(names(await offload(config, { home, goes }))).toEqual([])
    // Nor does anything of a task's move when the core can't say which go on.
    const unknown = async () => await Promise.resolve(null)
    expect(names(await offload(config, { home, now, goes: unknown }))).toEqual([])
    expect(names(await offload(config, { home, now, goes }))).toEqual(["done"])
    closeSync(held)
    expect(names(await offload(config, { home, now, goes }))).toEqual(["open"])
  })

  test("moves nothing when the machine there would drop under its floor", async () => {
    const home = path.join(dir, "home2")
    put(path.join(home, "out/big/f.bin"), "f".repeat(1000), 20)
    const done = await offload(
      { to: path.join(dir, "away2"), folders: ["~/out"], minFreeGb: 1_000_000 },
      { home, now },
    )
    expect(done.moved).toEqual([])
    expect(done.failed[0]).toContain("would drop under")
    expect(existsSync(path.join(home, "out/big/f.bin"))).toBe(true)
  })

  test("reads rsync's listing, digits grouped or not", () => {
    expect(
      listed(
        [
          "drwxr-xr-x            128 2026/12/01 10:00:00 old",
          "-rw-r--r--          5,000 2026/12/01 10:00:00 old/a.txt",
          "-rw-r--r--              1 2026/12/01 10:00:00 old/b with space.txt",
          "lrwxr-xr-x              5 2026/12/01 10:00:00 old/link -> a.txt",
        ].join("\n"),
      ),
    ).toEqual({ files: 2, bytes: 5001 })
  })
})
