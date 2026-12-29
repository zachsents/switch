// Dec 21: a blocked task's TestFlight upload, still running, was stopped twice as "left by" a task
// "which is over": the sweep's list of what goes on had no "blocked". Dec 19: an open item's check
// was stopped three times as "left by space:home, which is over", its space's conversation idle.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

import { loadRules, look } from "./strays.ts"
import { going, ownerIn, resumable } from "./works.ts"

const STATUS: Record<string, string> = {
  "task-blocked": "blocked",
  "task-running": "running",
  "task-waiting": "waiting",
  "task-limited": "limited",
  "task-interrupted": "interrupted",
  "task-done": "done",
  "task-failed": "failed",
  "space:idle": "done",
  "space:busy": "running",
}
/** Scripts by id: whose (a space's own item check has no thread), and how each stands. */
const SCRIPTS: Record<string, { thread: string | null; status: string }> = {
  "s-0000000001": { thread: null, status: "running" },
  "s-0000000002": { thread: null, status: "retired" },
  "s-0000000003": { thread: "space:idle", status: "running" },
  "s-0000000004": { thread: "space:busy", status: "ended" },
  "s-0000000005": { thread: "task-waiting", status: "ended" },
  "s-0000000006": { thread: "task-done", status: "retired" },
  "s-0000000007": { thread: "task-failed", status: "running" },
}
const Asked = Schema.Struct({
  from: Schema.String,
  where: Schema.Array(Schema.Struct({ field: Schema.String, value: Schema.Array(Schema.String) })),
})
/** What the core answers, as its query tool does: the rows asked for and no others. */
const answer = async (request: Request) => {
  const { from, where } = Schema.decodeUnknownSync(Asked)(await request.json())
  const wanted = where[0]?.value ?? []
  const rows =
    from === "scripts"
      ? Object.entries(SCRIPTS).map(([id, s]) => ({ id, ...s }))
      : Object.entries(STATUS).map(([thread, status]) => ({ id: thread, thread, status }))
  return Response.json({
    structuredContent: { rows: rows.filter((row) => wanted.includes(row.id)) },
  })
}
let broken = false
const core = Bun.serve({
  port: 0,
  fetch: async (request) => (broken ? new Response("{}", { status: 500 }) : await answer(request)),
})
const was = process.env.SWITCH_URL
const dir = mkdtempSync(path.join(tmpdir(), "works-"))

beforeAll(() => {
  process.env.SWITCH_URL = core.url.origin
})
afterAll(async () => {
  if (was === undefined) {
    delete process.env.SWITCH_URL
  } else {
    process.env.SWITCH_URL = was
  }
  rmSync(dir, { recursive: true, force: true })
  await core.stop(true)
})

test("a blocked work goes on, as a running or waiting one; a finished one is over", async () => {
  const tasks = Object.keys(STATUS).filter((w) => w.startsWith("task-"))
  const live = await going([...tasks, "task-unknown"])
  expect([...(live ?? [])].toSorted()).toEqual([
    "task-blocked",
    "task-interrupted",
    "task-limited",
    "task-running",
    "task-waiting",
  ])
})

test("null when the core can't say", async () => {
  broken = true
  expect(await going(["task-blocked"])).toBeNull()
  expect(await going(["s-0000000001"])).toBeNull()
  broken = false
})

test("a script goes on while Switch runs it, and past that only as its task does", async () => {
  const live = await going([...Object.keys(SCRIPTS), "s-00000000ff"])
  expect([...(live ?? [])].filter((w) => w.startsWith("s-")).toSorted()).toEqual([
    "s-0000000001",
    "s-0000000003",
    "s-0000000005",
    "s-0000000007",
  ])
})

test("a process is its script's, by its mark or the file it runs, else its work's", () => {
  const env = "node a.js SWITCH_RUN=s-0000000001:42 SWITCH_WORK=space:idle"
  expect(ownerIn(env)).toBe("s-0000000001")
  expect(ownerIn("/bin/sh -c x script /h/scripts/s-0000000001/run /h/code.1")).toBe("s-0000000001")
  expect(ownerIn("tail -f /h/scripts/s-0000000001/log")).toBeNull()
  expect(ownerIn("node a.js SWITCH_WORK=space:idle")).toBe("space:idle")
})

/** A process left to launchd carrying `work`'s mark, as a script's runner is; its pid. */
const orphan = async (work: string) => {
  const file = path.join(dir, work)
  const program = `require("node:fs").writeFileSync(${JSON.stringify(file)}, String(process.pid)); setTimeout(() => {}, 60000)`
  spawn("/bin/sh", ["-c", '"$0" -e "$1" > /dev/null 2>&1 &', process.execPath, program], {
    env: { ...process.env, SWITCH_WORK: work },
    stdio: "ignore",
  })
  for (let i = 0; i < 100 && !existsSync(file); i += 1) {
    await Bun.sleep(50)
  }
  return Number(await Bun.file(file).text())
}

test.if(process.platform === "darwin")(
  "the sweep never marks a blocked work's process over, and does a finished one's",
  async () => {
    const [blocked, done] = [await orphan("task-blocked"), await orphan("task-done")]
    try {
      const found = await look(path.join(dir, "strays.json"), going)
      const what = (pid: number) => found.find((s) => s.pid === pid)?.what ?? ""
      expect(what(blocked)).toStartWith("task-blocked's, which goes on")
      expect(what(done)).toStartWith("left by task-done, which is over")
    } finally {
      process.kill(blocked)
      process.kill(done)
    }
  },
  30_000,
)

/** An item check's processes as its host starts them, all of them macOS's (no environment to read). */
const check = async (id: string, work: string, inner: string) => {
  const folder = path.join(dir, "scripts", id)
  mkdirSync(folder, { recursive: true })
  const run = path.join(folder, "run")
  writeFileSync(run, `while :; do\n  ${inner}\n  sleep 1\ndone\n`)
  spawn(
    "/bin/sh",
    [
      "-c",
      '/bin/sh -c "/bin/sh \\"\\$1\\"; :" script "$0" > /dev/null 2>&1 & echo $! > "$1"',
      run,
      path.join(folder, "pid"),
    ],
    {
      env: { ...process.env, SWITCH_WORK: work, SWITCH_RUN: `${id}:1` },
      stdio: "ignore",
    },
  )
  for (let i = 0; i < 100 && !existsSync(path.join(folder, "pid")); i += 1) {
    await Bun.sleep(50)
  }
  await Bun.sleep(300)
  return Number(await Bun.file(path.join(folder, "pid")).text())
}

test.if(process.platform === "darwin")(
  "an open item's check stays while its space is idle; a closed one's is over, its wait just begun",
  async () => {
    const rules = path.join(dir, "checks.json")
    // What a check runs shows its marks only while it's a program of the user's own.
    const inner = `"${process.execPath}" -e "setTimeout(() => {}, 1500)"`
    const open = await check("s-0000000001", "space:idle", inner)
    const closed = await check("s-0000000002", "space:idle", inner)
    try {
      const found = await look(rules, going)
      const of = (pid: number) => found.find((s) => s.pid === pid)
      expect(of(open)?.what).toStartWith("s-0000000001's, which goes on")
      expect(of(open)?.stopInS).toBeNull()
      expect(of(closed)?.what).toStartWith("left by s-0000000002, which is over")
      const { seen } = loadRules(rules)
      expect(Object.keys(seen).some((k) => k.startsWith(`${open}:`))).toBe(false)
      expect(Object.keys(seen).some((k) => k.startsWith(`${closed}:`))).toBe(true)
    } finally {
      for (const pid of [open, closed]) {
        // Its loop first, while it's still this one's child.
        spawnSync("/usr/bin/pkill", ["-P", String(pid)])
        try {
          process.kill(pid)
        } catch {
          // It ended with its loop.
        }
      }
    }
  },
  30_000,
)

test.if(process.platform === "darwin")("what nothing claims starts no wait", async () => {
  const rules = path.join(dir, "unclaimed.json")
  const file = path.join(dir, "plain")
  spawn(
    "/bin/sh",
    [
      "-c",
      '/bin/sh -c "while :; do sleep 1; done" plain-loop > /dev/null 2>&1 & echo $! > "$0"',
      file,
    ],
    { stdio: "ignore" },
  )
  for (let i = 0; i < 100 && !existsSync(file); i += 1) {
    await Bun.sleep(50)
  }
  await Bun.sleep(200)
  const pid = Number(await Bun.file(file).text())
  try {
    const found = await look(rules, going)
    expect(found.find((s) => s.pid === pid)?.kind).toBe("unclaimed")
    expect(Object.keys(loadRules(rules).seen).some((k) => k.startsWith(`${pid}:`))).toBe(false)
  } finally {
    process.kill(pid)
  }
})

test("a task that goes on keeps only its newest session, and none once compacted", async () => {
  const SessionQuery = Schema.Struct({
    from: Schema.String,
    fields: Schema.Array(Schema.String),
    where: Schema.Array(
      Schema.Struct({ field: Schema.String, op: Schema.String, value: Schema.String }),
    ),
  })
  let rows: readonly object[] = [{ session: "S-NEW" }, { session: "" }, { session: null }]
  let sound = true
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const asked = Schema.decodeUnknownSync(SessionQuery)(await request.json())
      expect(asked).toEqual({
        from: "work",
        fields: ["session"],
        where: [
          { field: "thread", op: "startsWith", value: "task-" },
          { field: "status", op: "!=", value: "done" },
          { field: "status", op: "!=", value: "failed" },
        ],
      })
      return Response.json({ structuredContent: { rows }, isError: !sound })
    },
  })
  const prior = process.env.SWITCH_URL
  process.env.SWITCH_URL = String(server.url).replace(/\/$/u, "")
  try {
    expect(await resumable()).toEqual(new Set(["s-new"]))
    rows = [{}]
    expect(await resumable()).toBeNull()
    rows = Array.from({ length: 500 }, () => ({ session: "S-FULL" }))
    expect(await resumable()).toBeNull()
    rows = []
    expect(await resumable()).toEqual(new Set())
    sound = false
    expect(await resumable()).toBeNull()
  } finally {
    process.env.SWITCH_URL = prior
    await server.stop(true)
  }
})
