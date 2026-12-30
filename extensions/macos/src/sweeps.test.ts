import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  compressTranscripts,
  dropCompressedTranscripts,
  dropCompressedWhenShort,
  packer,
  tidyDeviceSupport,
  tidyLeftovers,
  tidySimulatorSnapshots,
  tidyWorktrees,
  isGone,
  remove,
  reposWorkedIn,
  sweepIdle,
  tidyAppClones,
  workFolders,
  workHolds,
} from "./sweeps.ts"

const dir = mkdtempSync(path.join(tmpdir(), "tidy-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const aged = (folder: string, hours: number) => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(path.join(folder, "data"), "x".repeat(4096))
  const at = new Date(Date.now() - hours * 3_600_000)
  utimesSync(path.join(folder, "data"), at, at)
  utimesSync(folder, at, at)
}

describe("tidyLeftovers", () => {
  test("takes what finished work left and nothing else", async () => {
    const temps = path.join(dir, "tmp")
    const scratch = path.join(dir, "scratch")
    aged(path.join(temps, "old-run"), 30)
    aged(path.join(temps, "new-run"), 1)
    aged(path.join(temps, "claude-501"), 100)
    aged(path.join(scratch, "task-0123456789ab"), 100)
    aged(path.join(scratch, "task-ba9876543210"), 10)
    aged(path.join(scratch, "glass"), 100)
    const none = async () => await Promise.resolve(new Set<string>())
    const done = await tidyLeftovers({ temps: [temps], scratch, least: 1, going: none })
    expect(done.map((d) => path.basename(d.folder)).toSorted()).toEqual([
      "old-run",
      "task-0123456789ab",
    ])
    expect(existsSync(path.join(temps, "new-run"))).toBe(true)
    expect(existsSync(path.join(temps, "claude-501"))).toBe(true)
    expect(existsSync(path.join(scratch, "task-ba9876543210"))).toBe(true)
    expect(existsSync(path.join(scratch, "glass"))).toBe(true)
  })
})

describe("tidyLeftovers and tasks that go on", () => {
  const [open, over] = ["task-aaaaaaaaaaaa", "task-bbbbbbbbbbbb"]
  const made = (name: string) => {
    const temps = path.join(dir, name, "tmp")
    const scratch = path.join(dir, name, "scratch")
    for (const t of [open, over]) {
      aged(path.join(scratch, t), 100)
      aged(path.join(temps, `${t}-build`), 100)
    }
    return { temps: [temps], scratch, least: 1 }
  }

  test("a blocked task's folders stay however old, a finished one's go", async () => {
    const going = async () => await Promise.resolve(new Set([open]))
    const done = await tidyLeftovers({ ...made("held"), going })
    expect(done.map((d) => path.basename(d.folder)).toSorted()).toEqual([over, `${over}-build`])
  })

  test("all stay when the core can't say", async () => {
    const going = async () => await Promise.resolve(null)
    expect(await tidyLeftovers({ ...made("unsaid"), going })).toEqual([])
  })
})

describe("sweepIdle", () => {
  test("keeps a served worktree's build folders and small ones, takes an idle one's", async () => {
    const root = path.join(realpathSync(dir), "served")
    const works = ["site", "idle", "open"].map((name) => {
      const worktree = path.join(root, name)
      const dist = path.join(worktree, "apps/web/dist")
      aged(dist, 5)
      return { worktree, folders: [dist] }
    })
    const [site, idle, open] = works.map((w) => w.worktree)
    // A server works in the root and names no build folder; an open session there only sits.
    const server = spawn(
      process.execPath,
      ["-e", "Bun.serve({ port: 0, fetch: () => new Response() }); console.log('up')"],
      { cwd: site, stdio: ["ignore", "pipe", "ignore"] },
    )
    const session = spawn("sleep", ["60"], { cwd: open, stdio: "ignore" })
    const s = { works, folders: works.flatMap((w) => w.folders) }
    try {
      await once(server.stdout, "data")
      const small = await sweepIdle(s, 60_000, Number.POSITIVE_INFINITY)
      expect(small).toEqual([])
      const swept = await sweepIdle(s, 60_000, Number.POSITIVE_INFINITY, 1)
      expect(swept.map((x) => x.worktree).toSorted()).toEqual([idle, open])
    } finally {
      server.kill()
      session.kill()
    }
    expect(works.map((w) => existsSync(w.folders[0] ?? ""))).toEqual([true, false, false])
  }, 90_000)
})

describe("compressTranscripts", () => {
  const gzip = packer("")
  const none = async () => await Promise.resolve(new Set<string>())
  test("compresses only old subagent files, keeping the session's own transcript", async () => {
    const root = path.join(dir, "claude")
    const old = path.join(root, "a/projects/p/s1/subagents/agent-x.jsonl")
    const own = path.join(root, "a/projects/p/s1.jsonl")
    const fresh = path.join(root, "a/projects/p/s2/subagents/agent-y.jsonl")
    for (const f of [old, own, fresh]) {
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, "x".repeat(200_000))
    }
    const at = new Date(Date.now() - 10 * 86_400_000)
    utimesSync(old, at, at)
    utimesSync(own, at, at)
    const freed = await compressTranscripts(root, 7, 60_000, 30, none, gzip)
    expect(freed).toBeGreaterThan(100_000)
    expect(existsSync(`${old}.gz`)).toBe(true)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(own)).toBe(true)
    expect(existsSync(fresh)).toBe(true)
  })

  test("compresses a session's own transcript once old, unless a process still runs it", async () => {
    const root = path.join(dir, "claude-own")
    const idle = path.join(root, "a/projects/p/0b1e0174-cd5a-3555-c474-000000000001.jsonl")
    const recent = path.join(root, "a/projects/p/0b1e0174-cd5a-3555-c474-000000000002.jsonl")
    const running = path.join(root, "a/projects/p/0b1e0174-cd5a-3555-c474-000000000003.jsonl")
    for (const f of [idle, recent, running]) {
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, "x".repeat(200_000))
    }
    const at = new Date(Date.now() - 10 * 86_400_000)
    utimesSync(idle, at, at)
    utimesSync(running, at, at)
    const proc = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 30000)",
      "--resume",
      "0b1e0174-cd5a-3555-c474-000000000003",
    ])
    await Bun.sleep(200)
    const freed = await compressTranscripts(root, 3, 60_000, 7, none, gzip).finally(() => {
      proc.kill()
    })
    expect(freed).toBeGreaterThan(100_000)
    expect(existsSync(`${idle}.gz`)).toBe(true)
    expect(existsSync(idle)).toBe(false)
    expect(existsSync(recent)).toBe(true)
    expect(existsSync(running)).toBe(true)
  })

  test("takes a day-old file at a day, and none of a session a task would resume or an open one", async () => {
    const root = path.join(dir, "claude-day")
    const p = (n: number, more = ".jsonl") =>
      path.join(root, `a/projects/p/0b1e0174-cd5a-3555-c474-0000000000${n}${more}`)
    const live = "0b1e0174-cd5a-3555-c474-000000000022"
    const [day, under, own, side, held] = [
      p(21),
      p(23),
      p(22),
      p(22, "/subagents/agent-x.jsonl"),
      p(24),
    ]
    const words = "a line of a session\n".repeat(10_000)
    for (const f of [day, under, own, side, held]) {
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, words)
      const at = new Date(Date.now() - (f === under ? 23 : 25) * 3_600_000)
      utimesSync(f, at, at)
    }
    const resumed = async () => await Promise.resolve(new Set([live]))
    const unknown = async () => await Promise.resolve(null)
    expect(await compressTranscripts(root, 1, 60_000, 1, unknown, gzip)).toBe(0)
    expect(existsSync(day)).toBe(true)
    const holds = spawn("sleep", ["30"], { stdio: [openSync(held, "r"), "ignore", "ignore"] })
    await Bun.sleep(200)
    await compressTranscripts(root, 1, 60_000, 1, resumed, gzip).finally(() => {
      holds.kill()
    })
    expect(execFileSync("gzip", ["-dc", `${day}.gz`], { encoding: "utf-8" })).toBe(words)
    expect(existsSync(day)).toBe(false)
    for (const f of [under, own, side, held]) {
      expect(existsSync(f)).toBe(true)
      expect(existsSync(`${f}.gz`)).toBe(false)
    }
  }, 60_000)
})

const zstd = packer()
test.if(zstd.ends === "zst")(
  "zstd finds a picture written again megabytes on",
  async () => {
    const root = path.join(dir, "claude-zst")
    const file = path.join(root, "a/projects/p/0b1e0174-cd5a-3555-c474-000000000031.jsonl")
    const picture = randomBytes(6_000_000).toString("base64")
    const text = `${picture}\n${picture}\n${picture}\n`
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, text)
    const at = new Date(Date.now() - 2 * 86_400_000)
    utimesSync(file, at, at)
    const none = async () => await Promise.resolve(new Set<string>())
    expect(await compressTranscripts(root, 1, 60_000, 1, none)).toBeGreaterThan(text.length * 0.7)
    expect(existsSync(file)).toBe(false)
    const read = execFileSync(zstd.unpack, ["-dc", `${file}.zst`], { maxBuffer: 2 * text.length })
    expect(read.equals(Buffer.from(text))).toBe(true)
    // It keeps its original's time, which its 14 days count from.
    expect(Math.abs(statSync(`${file}.zst`).mtimeMs - at.getTime())).toBeLessThan(1000)
    expect(await dropCompressedTranscripts(root, 1)).toBeGreaterThan(0)
    expect(existsSync(`${file}.zst`)).toBe(false)
  },
  60_000,
)

describe("dropCompressedTranscripts", () => {
  test("deletes old compressed session files, never a running session's or an open one", async () => {
    const root = path.join(dir, "claude-gz")
    const p = (name: string) => path.join(root, "a/projects/p", name)
    const old = p("0b1e0174-cd5a-3555-c474-000000000011.jsonl.gz")
    const oldSide = p("0b1e0174-cd5a-3555-c474-000000000012/subagents/agent-x.jsonl.gz")
    const recent = p("0b1e0174-cd5a-3555-c474-000000000013.jsonl.gz")
    const running = p("0b1e0174-cd5a-3555-c474-000000000014.jsonl.gz")
    const runningSide = p("0b1e0174-cd5a-3555-c474-000000000014/tool-results/t.txt.gz")
    const held = p("0b1e0174-cd5a-3555-c474-000000000015.jsonl.gz")
    const plain = p("0b1e0174-cd5a-3555-c474-000000000016.jsonl")
    const outside = path.join(root, "a/other/0b1e0174-cd5a-3555-c474-000000000017.jsonl.gz")
    const all = [old, oldSide, recent, running, runningSide, held, plain, outside]
    const at = new Date(Date.now() - 20 * 86_400_000)
    for (const f of all) {
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, "x".repeat(10_000))
      if (f !== recent) {
        utimesSync(f, at, at)
      }
    }
    const runs = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 30000)",
      "--resume",
      "0b1e0174-cd5a-3555-c474-000000000014",
    ])
    // Held open on its stdin, so its path is on no command line: only lsof sees it.
    const holds = spawn("sleep", ["30"], { stdio: [openSync(held, "r"), "ignore", "ignore"] })
    await Bun.sleep(300)
    const freed = await dropCompressedTranscripts(root, 14).finally(() => {
      runs.kill()
      holds.kill()
    })
    expect(freed).toBe(20_000)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(oldSide)).toBe(false)
    for (const f of [recent, running, runningSide, held, plain, outside]) {
      expect(existsSync(f)).toBe(true)
    }
  })
})

describe("dropCompressedWhenShort", () => {
  const setup = (name: string) => {
    const root = path.join(dir, name)
    const make = (n: number, days: number, ends = ".jsonl.gz") => {
      const f = path.join(root, `a/projects/p/0b1e0174-cd5a-3555-c474-0000000000${n}${ends}`)
      mkdirSync(path.dirname(f), { recursive: true })
      writeFileSync(f, "x".repeat(10_000))
      const at = new Date(Date.now() - days * 86_400_000)
      utimesSync(f, at, at)
      return f
    }
    return { root, make }
  }
  const rule = { days: 7, least: 100_000 }

  test("takes the oldest past its days first, and stops once there's room", async () => {
    const { root, make } = setup("short")
    const [nine, twelve, ten] = [make(41, 9), make(42, 12), make(43, 10)]
    const six = make(44, 6.9)
    const plain = make(45, 12, ".jsonl")
    // The volume's own figure stays behind: what's deleted counts by itself.
    expect(await dropCompressedWhenShort(rule, root, () => 85_000)).toBe(20_000)
    expect([twelve, ten, nine, six, plain].map((f) => existsSync(f))).toEqual([
      false,
      false,
      true,
      true,
      true,
    ])
    expect(await dropCompressedWhenShort(rule, root, () => 0)).toBe(10_000)
    expect([nine, six, plain].map((f) => existsSync(f))).toEqual([false, true, true])
  })

  test("takes nothing with room, nor a running session's or an open one", async () => {
    const { root, make } = setup("roomy")
    const [free, running, held] = [make(51, 12), make(52, 12), make(53, 12)]
    expect(await dropCompressedWhenShort(rule, root, () => 100_000)).toBe(0)
    expect(existsSync(free)).toBe(true)
    const runs = spawn(process.execPath, [
      "-e",
      "setTimeout(() => {}, 30000)",
      "--resume",
      "0b1e0174-cd5a-3555-c474-000000000052",
    ])
    const holds = spawn("sleep", ["30"], { stdio: [openSync(held, "r"), "ignore", "ignore"] })
    await Bun.sleep(300)
    const freed = await dropCompressedWhenShort(rule, root, () => 0).finally(() => {
      runs.kill()
      holds.kill()
    })
    expect(freed).toBe(10_000)
    expect([free, running, held].map((f) => existsSync(f))).toEqual([false, true, true])
  })
})

describe("tidyWorktrees", () => {
  const sh = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      stdio: "pipe",
    })
  test("removes a pushed, clean, quiet worktree and keeps one with unpushed work", async () => {
    const base = path.join(dir, "git")
    const remote = path.join(base, "remote.git")
    const main = path.join(base, "main")
    const wts = path.join(base, "wt")
    mkdirSync(wts, { recursive: true })
    sh(base, "init", "-q", "--bare", remote)
    sh(base, "clone", "-q", remote, main)
    writeFileSync(path.join(main, "a.txt"), "a")
    sh(main, "add", ".")
    sh(main, "commit", "-qm", "a")
    sh(main, "push", "-q", "origin", "HEAD:main")
    sh(main, "worktree", "add", "-q", path.join(wts, "done"), "-b", "done")
    sh(main, "worktree", "add", "-q", path.join(wts, "unpushed"), "-b", "unpushed")
    writeFileSync(path.join(wts, "unpushed", "b.txt"), "b")
    sh(path.join(wts, "unpushed"), "add", ".")
    sh(path.join(wts, "unpushed"), "commit", "-qm", "b")
    mkdirSync(path.join(wts, "unpushed", "node_modules"), { recursive: true })
    writeFileSync(path.join(wts, "unpushed", "node_modules", "x"), "x".repeat(5000))
    writeFileSync(path.join(wts, "unpushed", ".gitignore"), "node_modules\n")
    for (const w of ["done", "unpushed"]) {
      const old = new Date(Date.now() - 3 * 86_400_000)
      const gitdir = path.join(main, ".git/worktrees", w)
      const files = ["a.txt", "b.txt", ".gitignore"].map((n) => path.join(wts, w, n))
      for (const f of [
        ...files,
        path.join(wts, w),
        path.join(gitdir, "HEAD"),
        path.join(gitdir, "index"),
      ]) {
        if (existsSync(f)) {
          utimesSync(f, old, old)
        }
      }
    }
    await tidyWorktrees(3_600_000, [wts])
    expect(existsSync(path.join(wts, "done"))).toBe(false)
    expect(existsSync(path.join(wts, "unpushed", "b.txt"))).toBe(true)
  })
})

describe("tidyDeviceSupport", () => {
  test("keeps the newest version and recent ones, removes older idle ones", async () => {
    const place = path.join(dir, "ds")
    aged(path.join(place, "17.0"), 24 * 60)
    aged(path.join(place, "18.0"), 24 * 40)
    aged(path.join(place, "19.0"), 24 * 2)
    const done = await tidyDeviceSupport(21, 1, [place])
    expect(done.map((d) => path.basename(d.folder)).toSorted()).toEqual(["17.0", "18.0"])
    expect(existsSync(path.join(place, "19.0"))).toBe(true)
  })
})

describe("tidySimulatorSnapshots", () => {
  test("clears a shut-down simulator's poster snapshots, keeping the posters and a booted one's", async () => {
    const devices = path.join(dir, "devices")
    const posters = "data/Library/Application Support/PRBPosterExtensionDataStore/61/Extensions/x"
    const version = "descriptors/A/versions/1"
    for (const [udid, state] of [
      ["down", 1],
      ["up", 3],
    ] as const) {
      const device = path.join(devices, udid)
      aged(path.join(device, posters, version, "scratch/SnapshotCache.cachedb/bundle"), 2)
      aged(path.join(device, posters, version, "contents"), 2)
      const plist = path.join(device, "device.plist")
      writeFileSync(plist, "{}")
      execFileSync("plutil", ["-convert", "xml1", plist])
      execFileSync("plutil", ["-insert", "state", "-integer", String(state), plist])
      const at = new Date(Date.now() - 3_600_000)
      utimesSync(plist, at, at)
    }
    const done = await tidySimulatorSnapshots(devices)
    expect(done.map((d) => d.folder)).toEqual([
      path.join(devices, "down", posters, version, "scratch/SnapshotCache.cachedb"),
    ])
    expect(existsSync(path.join(devices, "down", posters, version, "contents"))).toBe(true)
    expect(
      existsSync(path.join(devices, "up", posters, version, "scratch/SnapshotCache.cachedb")),
    ).toBe(true)
  })
})

describe("tidyAppClones", () => {
  test("removes old copies nothing has open, and nothing else", async () => {
    const root = path.join(realpathSync(dir), "X")
    const at = (name: string) => path.join(root, "com.example.App.code_sign_clone", name)
    const old = at("code_sign_clone.aaaaaa")
    const open = at("code_sign_clone.bbbbbb")
    const fresh = at("code_sign_clone.cccccc")
    const other = at("notes")
    const elsewhere = path.join(root, "com.example.App", "code_sign_clone.dddddd")
    aged(old, 5)
    aged(open, 5)
    aged(fresh, 0)
    aged(other, 5)
    aged(elsewhere, 5)
    const holds = spawn("sleep", ["60"], {
      stdio: [openSync(path.join(open, "data"), "r"), "ignore", "ignore"],
    })
    await Bun.sleep(300)
    const done = await tidyAppClones(root).finally(() => {
      holds.kill()
    })
    expect(done.map((d) => d.folder)).toEqual([`1 leftover app copies in ${root}`])
    expect(existsSync(old)).toBe(false)
    for (const p of [open, fresh, other, elsewhere]) {
      expect(existsSync(p)).toBe(true)
    }
  }, 60_000)
})

describe("tidyAppClones, a running app's own", () => {
  test("keeps the copy a running app made as it started, until it quits", async () => {
    const base = path.join(realpathSync(dir), "owner")
    const program = path.join(base, "Example.app/Contents/MacOS/Example")
    mkdirSync(path.dirname(program), { recursive: true })
    writeFileSync(program, "#!/bin/sh\nread -r _\n", { mode: 0o755 })
    const app = spawn(program, [], { stdio: ["pipe", "ignore", "ignore"] })
    await once(app, "spawn")
    const at = (name: string, bundle: string) => {
      const clone = path.join(base, "X/com.example.App.code_sign_clone", name)
      aged(path.join(clone, bundle), 0)
      return clone
    }
    const own = at("code_sign_clone.aaaaaa", "Example.app.bundle")
    const another = at("code_sign_clone.bbbbbb", "Other.app.bundle")
    const earlier = at("code_sign_clone.cccccc", "Example.app.bundle")
    const before = new Date(Date.now() - 5 * 3_600_000)
    utimesSync(earlier, before, before)
    // A folder's time is finer than the clock's: made this millisecond, it's newer than now.
    await Bun.sleep(50)
    await tidyAppClones(path.join(base, "X"), 0).finally(() => {
      app.kill()
    })
    expect([own, another, earlier].map((p) => existsSync(p))).toEqual([true, false, false])
    await Bun.sleep(300)
    await tidyAppClones(path.join(base, "X"), 0)
    expect(existsSync(own)).toBe(false)
  }, 60_000)
})

describe("workHolds", () => {
  test("counts each running task's scratch, worktree builds and marked outputs, and flags one over budget", async () => {
    const scratch = path.join(dir, "held", "scratch")
    const tree = path.join(dir, "held", "wt", "feature")
    const target = path.join(tree, "target")
    const render = path.join(dir, "held", "analysis", "render", "jobs", "job-1")
    const big = path.join(scratch, "task-aaaaaaaaaaaa")
    mkdirSync(big, { recursive: true })
    writeFileSync(path.join(big, "small"), "x".repeat(8192))
    mkdirSync(path.join(scratch, "task-bbbbbbbbbbbb", "sub"), { recursive: true })
    mkdirSync(path.join(scratch, "shared-run"), { recursive: true })
    mkdirSync(target, { recursive: true })
    mkdirSync(render, { recursive: true })
    const cwds = new Map<string, readonly string[]>([
      // Works in another task's scratch and a shared one: only the shared one is its.
      [
        "task-aaaaaaaaaaaa",
        [path.join(scratch, "task-bbbbbbbbbbbb", "sub"), path.join(scratch, "shared-run")],
      ],
      ["task-cccccccccccc", [path.join(tree, "src")]],
      ["task-dddddddddddd", []],
    ])
    const marked = new Map([[render, "task-dddddddddddd"]])
    const worktrees = [{ worktree: tree, folders: [target] }]
    const folders = workFolders(cwds, worktrees, marked, scratch)
    expect(
      folders
        .get("task-aaaaaaaaaaaa")
        ?.map((f) => path.basename(f.folder))
        .toSorted(),
    ).toEqual(["shared-run", "task-aaaaaaaaaaaa"])
    expect(folders.get("task-cccccccccccc")).toEqual([{ folder: target, build: true }])
    expect(folders.get("task-dddddddddddd")).toEqual([{ folder: render, build: false }])

    const holds = await workHolds(
      { folders: [target], works: worktrees },
      { cwds, marked, scratch },
    )
    const a = holds.find((h) => h.work === "task-aaaaaaaaaaaa")
    expect(a?.keeps).toBeGreaterThan(0)
    expect(a?.builds).toBe(0)
    expect(a?.over).toBe(false)
    expect(holds.map((h) => h.work)).toContain("task-cccccccccccc")

    // Past a keeps budget of 4 KB, the task with 8 KB of scratch is over; the empty ones aren't.
    const tight = await workHolds(
      { folders: [target], works: worktrees },
      { cwds, marked, scratch },
      { builds: 4096, keeps: 4096 },
    )
    expect(tight.filter((h) => h.over).map((h) => h.work)).toEqual(["task-aaaaaaaaaaaa"])
  })
})

describe("work in a repository", () => {
  test("charges a task for the big files made lately in the repository it works in, not the rest", async () => {
    const code = path.join(dir, "fresh", "code")
    const repo = path.join(code, "model")
    const tree = path.join(code, "worktrees", "feature")
    mkdirSync(path.join(repo, ".git"), { recursive: true })
    mkdirSync(path.join(repo, "data", "runs"), { recursive: true })
    mkdirSync(path.join(tree, "src"), { recursive: true })
    writeFileSync(path.join(repo, "data", "runs", "weights.bin"), "x".repeat(64 * 1024))
    writeFileSync(path.join(repo, "data", "small.txt"), "x")
    const cwds = new Map<string, readonly string[]>([
      ["task-aaaaaaaaaaaa", [path.join(repo, "data")]],
      ["task-bbbbbbbbbbbb", [path.join(tree, "src")]],
    ])
    const worktrees = [{ worktree: tree, folders: [] }]
    expect(reposWorkedIn(cwds, worktrees, code)).toEqual(new Map([["task-aaaaaaaaaaaa", [repo]]]))

    const holds = await workHolds(
      { folders: [], works: worktrees },
      {
        cwds,
        marked: new Map(),
        scratch: path.join(dir, "fresh", "scratch"),
        code,
        freshMin: 32 * 1024,
      },
      { builds: 1e12, keeps: 32 * 1024 },
    )
    const a = holds.find((h) => h.work === "task-aaaaaaaaaaaa")
    expect(a?.folders.map((f) => path.basename(f.folder))).toEqual(["weights.bin"])
    expect(a?.over).toBe(true)
    expect(holds.some((h) => h.work === "task-bbbbbbbbbbbb")).toBe(false)
  })
})

describe("remove", () => {
  const gone = (p: string) =>
    Object.assign(new Error(`ENOENT: no such file or directory, lstat '${p}'`), { code: "ENOENT" })

  test("skips what another process deletes mid-walk", async () => {
    const folder = path.join(dir, "vanish", "blobs-thread-x")
    mkdirSync(path.join(folder, "a"), { recursive: true })
    writeFileSync(path.join(folder, "a", "f"), "x".repeat(8192))
    let calls = 0
    // Another process takes the entry away first, then the walk's lstat finds it missing.
    const freed = await remove(folder, (p) => {
      calls += 1
      rmSync(path.join(p, "a"), { recursive: true, force: true })
      if (calls === 1) {
        throw gone(path.join(p, "a"))
      }
      rmSync(p, { recursive: true, force: true })
    })
    expect(existsSync(folder)).toBe(false)
    expect(freed).toBeGreaterThan(0)
    expect(calls).toBe(2)

    // The whole folder gone before removing: nothing to do, no failure.
    const twice = path.join(dir, "vanish", "blobs-thread-y")
    mkdirSync(twice, { recursive: true })
    expect(
      await remove(twice, (p) => {
        rmSync(p, { recursive: true, force: true })
        throw gone(p)
      }),
    ).toBe(0)
  })

  test("a folder already gone frees nothing and doesn't fail", async () => {
    expect(await remove(path.join(dir, "vanish", "never-there"))).toBe(0)
  })

  test("still fails on any other error", async () => {
    const folder = path.join(dir, "vanish", "locked")
    mkdirSync(folder, { recursive: true })
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    expect(isGone(denied)).toBe(false)
    let thrown: unknown = null
    try {
      await remove(folder, () => {
        throw denied
      })
    } catch (e) {
      thrown = e
    }
    expect(thrown).toBe(denied)
  })
})
