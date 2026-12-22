// Dec 21: a blocked task's TestFlight upload, still running, was stopped twice as "left by" a task
// "which is over": the sweep's list of what goes on had no "blocked".
import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { look } from "./strays.ts"
import { going } from "./works.ts"

const STATUS: Record<string, string> = {
  "task-blocked": "blocked",
  "task-running": "running",
  "task-waiting": "waiting",
  "task-limited": "limited",
  "task-interrupted": "interrupted",
  "task-done": "done",
  "task-failed": "failed",
}
let broken = false
const core = Bun.serve({
  port: 0,
  fetch: () =>
    broken
      ? new Response("{}", { status: 500 })
      : Response.json({
          structuredContent: {
            rows: Object.entries(STATUS).map(([thread, status]) => ({ thread, status })),
          },
        }),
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
  const live = await going([...Object.keys(STATUS), "task-unknown"])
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
  broken = false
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
