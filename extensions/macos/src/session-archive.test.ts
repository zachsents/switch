import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { archiveSessions, dropArchivedSessions, readTar } from "./session-archive.ts"

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "session-archive-")))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const DAY = 86_400_000
const now = Date.now()
const id = (n: number) => `0b1e0174-cd5a-3555-c474-0000000001${n}`
const none = async () => await Promise.resolve(new Set<string>())

/** A home with a login's session files, and a drive to move them to. */
const setUp = (name: string) => {
  const home = path.join(dir, name)
  const root = path.join(home, ".switch/accounts/claude")
  const volume = path.join(home, "drive")
  mkdirSync(volume, { recursive: true })
  const put = (rel: string, days: number, text = rel.repeat(300)) => {
    const file = path.join(root, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
    const at = new Date(now - days * DAY)
    utimesSync(file, at, at)
    return file
  }
  const where = {
    root,
    home,
    machine: "test-mac",
    now,
    held: none,
    mounted: () => true,
    settled: -DAY,
    least: 1,
  }
  const there = path.join(volume, "Archive/test-mac/.switch/accounts/claude/a")
  return { root, volume, put, where, there, config: { volume, minFreeGb: 0 } }
}

/** A tar's name, by how many days old its files are. */
const named = (days: number, more = "") =>
  `sessions-${new Date(now - days * DAY).toISOString().slice(0, 10)}${more}`

const lines = (file: string) =>
  readFileSync(file, "utf-8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>)

describe("archiveSessions", () => {
  test("moves old session files into a tar that brings each back, and keeps the rest", async () => {
    const { root, volume, put, where, there, config } = setUp("moves")
    const long = `a/projects/${"-Users-someone-a-long-folder".repeat(6)}/${id(10)}/subagents/agent-é.jsonl.gz`
    const gone = [
      `a/projects/p/${id(11)}.jsonl.zst`,
      `a/projects/p/${id(11)}/tool-results/t one.txt.gz`,
      long,
    ].map((rel) => ({ rel, file: put(rel, 6) }))
    const task = put(`a/projects/p/${id(12)}/subagents/agent-x.jsonl.gz`, 6)
    const held = put(`a/projects/p/${id(13)}.jsonl.gz`, 6)
    const runs = put(`a/projects/p/${id(14)}.jsonl.gz`, 6)
    const recent = put(`a/projects/p/${id(15)}.jsonl.gz`, 2)
    const plain = put(`a/projects/p/${id(16)}.jsonl`, 6)
    const nameless = put("a/projects/p/notes.gz", 6)
    const holder = spawn("sleep", ["60"], { stdio: [openSync(held, "r"), "ignore", "ignore"] })
    const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", id(14)])
    await Bun.sleep(300)
    const done = await archiveSessions(config, {
      ...where,
      held: async () => await Promise.resolve(new Set([id(12)])),
    }).finally(() => {
      holder.kill()
      runner.kill()
    })
    expect(done.failed).toEqual([])
    expect(done.tars.map((t) => t.files)).toEqual([3])
    expect(done.freed).toBeGreaterThan(0)
    for (const f of [task, held, runs, recent, plain, nameless]) {
      expect(existsSync(f)).toBe(true)
    }
    for (const { file } of gone) {
      expect(existsSync(file)).toBe(false)
    }
    const day = new Date(now - 6 * DAY).toISOString().slice(0, 10)
    expect(readdirSync(there).toSorted()).toEqual([
      `sessions-${day}.files.jsonl`,
      `sessions-${day}.tar`,
    ])
    expect(
      lines(path.join(there, `sessions-${day}.files.jsonl`))
        .map((l) => l.path as string)
        .toSorted(),
    ).toEqual(gone.map((g) => g.rel).toSorted())
    const [line] = lines(path.join(volume, "Archive/manifest.jsonl"))
    expect(line?.bytes).toBe(statSync(path.join(there, `sessions-${day}.tar`)).size)
    execFileSync("sh", ["-c", String(line?.restore)])
    for (const { rel, file } of gone) {
      expect(readFileSync(path.join(root, rel), "utf-8")).toBe(rel.repeat(300))
      expect(Math.abs(statSync(file).mtimeMs - (now - 6 * DAY))).toBeLessThan(1000)
    }
  }, 120_000)

  test("leaves everything when the drive isn't mounted, is short of room, or tasks can't be told", async () => {
    const { volume, put, where, config } = setUp("stays")
    const file = put(`a/projects/p/${id(20)}.jsonl.gz`, 6)
    const { mounted: _, ...unmounted } = where
    expect(await archiveSessions(config, unmounted)).toEqual({
      tars: [],
      freed: 0,
      failed: [],
      more: false,
    })
    const short = await archiveSessions({ volume, minFreeGb: 1e9 }, where)
    expect(short.failed).toHaveLength(1)
    const unknown = await archiveSessions(config, {
      ...where,
      held: async () => await Promise.resolve(null),
    })
    expect(unknown.failed).toHaveLength(1)
    expect(existsSync(file)).toBe(true)
    expect(existsSync(path.join(volume, "Archive"))).toBe(false)
  }, 120_000)
})

describe("dropArchivedSessions", () => {
  test("deletes a tar once its day is 14 days past, and says so in the drive's list", async () => {
    const { volume, where, there, config } = setUp("drops")
    mkdirSync(there, { recursive: true })
    for (const n of [named(16), named(16, "-2"), named(13)]) {
      writeFileSync(path.join(there, `${n}.tar`), "x")
      writeFileSync(path.join(there, `${n}.files.jsonl`), "{}")
    }
    writeFileSync(path.join(there, "notes.tar"), "x")
    expect(await dropArchivedSessions(config, where)).toBe(2)
    expect(readdirSync(there).toSorted()).toEqual(
      [`${named(13)}.files.jsonl`, `${named(13)}.tar`, "notes.tar"].toSorted(),
    )
    expect(
      lines(path.join(volume, "Archive/pruned.jsonl"))
        .map((l) => String(l.path))
        .toSorted(),
    ).toEqual([
      `Archive/test-mac/.switch/accounts/claude/a/${named(16, "-2")}.tar`,
      `Archive/test-mac/.switch/accounts/claude/a/${named(16)}.tar`,
    ])
  }, 60_000)
})

test("readTar refuses a tar cut short", async () => {
  const from = path.join(dir, "cut")
  mkdirSync(from)
  writeFileSync(path.join(from, "f"), "x".repeat(5000))
  const tar = execFileSync("tar", ["-cf", "-", "-C", from, "f"])
  const whole = await readTar(new Blob([new Uint8Array(tar)]).stream())
  expect(whole.members.get("f")?.size).toBe(5000)
  const cut = readTar(new Blob([new Uint8Array(tar.subarray(0, 3000))]).stream())
  await expect(cut).rejects.toThrow("ends early")
})
