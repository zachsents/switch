// Dec 18: a task designing a lock and hinge (CAD, FEA) ran at whatever effort a session got by
// default and came back under-engineered; delegate_task had no effort to give. A task's effort is
// its delegator's choice, high when it names none, kept on the task, and every session of it
// launches at it: a steer's as well, whatever effort the steer itself carried.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ThreadId } from "@switch/brain"

import {
  agentConfig,
  getThread,
  Hosts,
  Sessions,
  taskInfo,
  ThreadOpened,
  toArgs,
} from "@switch/agent"
import type { Machine } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "task-effort-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const SPACE = ThreadId.make("space:test")

/** Each launch's `--effort`; the process itself never starts. */
const launched = (into: string[]): Machine => ({
  id: "box",
  home: dir,
  provides: ["always-on"],
  env: {},
  spawn: (argv) => {
    const at = argv.indexOf("--effort")
    into.push(at === -1 ? "(none)" : (argv[at + 1] ?? ""))
    return Effect.die(new Error("no processes here"))
  },
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(null),
  reap: Effect.succeed(0),
})

const run = async (
  file: string,
  args: Readonly<Record<string, unknown>>,
  steer?: { readonly effort: string },
) => {
  const efforts: string[] = []
  const brain = Brain.layer({
    path: path.join(dir, file),
    events: agentConfig.events,
    projections: agentConfig.projections,
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
    recover: false,
    effort: Effect.succeed("medium"),
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(brain, Hosts.layer([{ id: "a", machine: launched(efforts) }])),
    ),
  )
  const runtime = ManagedRuntime.make(sessions)
  try {
    const parsed = toArgs(args)
    if (typeof parsed === "string") {
      throw new TypeError(parsed)
    }
    const info = await runtime.runPromise(
      Effect.gen(function* delegating() {
        yield* Effect.orDie(
          (yield* Brain).ingest([
            {
              id: EventId.make(`open:${SPACE}`),
              type: ThreadOpened.type,
              source: "agent",
              payload: {
                thread: SPACE,
                parent: null,
                title: "Space",
                cwd: dir,
                model: "heavy",
                permissions: { tools: ["Bash"], mode: "bypassPermissions", delegate: true },
              },
            },
          ]),
        )
        const s = yield* Sessions
        const exit = yield* Effect.exit(s.delegate(SPACE, parsed))
        return exit
      }),
    )
    const db = new Database(path.join(dir, file), { readonly: true })
    const task = db
      .query<{ thread: string }, []>("SELECT thread FROM threads WHERE parent IS NOT NULL")
      .get()?.thread
    const t = task === undefined ? null : getThread(db, ThreadId.make(task))
    db.close()
    if (steer !== undefined && t !== null) {
      await runtime.runPromise(
        Effect.exit(
          Effect.gen(function* steering() {
            yield* (yield* Sessions).send(t.thread, "and this too", { effort: steer.effort })
          }),
        ),
      )
    }
    return { efforts, status: t === null ? null : taskInfo(t), info: { exit: info } }
  } finally {
    await runtime.dispose()
  }
}

test("effort is checked, and high when none is given", () => {
  expect(toArgs({ task: "x", effort: "huge" })).toBe(
    "effort must be one of low, medium, high, xhigh, max",
  )
  const none = toArgs({ task: "x" })
  expect(typeof none === "string" ? none : none.effort).toBe("high")
  const max = toArgs({ task: "x", effort: "max" })
  expect(typeof max === "string" ? max : max.effort).toBe("max")
})

test("a task at max launches at max, shows it, and a steer keeps it", async () => {
  const { efforts, status } = await run(
    "max.db",
    { task: "design the hinge", title: "Hinge", effort: "max" },
    { effort: "low" },
  )
  expect(efforts.length).toBeGreaterThanOrEqual(2)
  expect(new Set(efforts)).toEqual(new Set(["max"]))
  expect(status?.effort).toBe("max")
})

test("a task that names no effort launches at high, not the chat default", async () => {
  const { efforts, status } = await run("default.db", { task: "look this up", title: "Lookup" })
  expect(efforts[0]).toBe("high")
  expect(status?.effort).toBe("high")
})

test("max on a subscription that has none is refused, not dropped", async () => {
  const { info } = await run("cursor.db", {
    task: "x",
    title: "X",
    effort: "max",
    model: "cursor:some-model",
  })
  expect(info.exit._tag).toBe("Failure")
  expect(String(info.exit)).toContain("cursor has no max effort")
})
