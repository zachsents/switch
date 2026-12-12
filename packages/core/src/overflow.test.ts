// Every Claude account at its usage limit: a turn moves to the overflow's subscription, tier for
// tier, instead of waiting for a reset (the user, Dec 12: "when every Claude account is at its
// limit, a turn should move to Codex/Astra instead of failing or waiting").
import { afterAll, expect, test } from "bun:test"
import { Effect, Exit, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, defineRead, EventId, ThreadId } from "@switch/brain"
import type { Incoming } from "@switch/brain"
import type { Subscription } from "@switch/models"

import { agentConfig, Hosts, Sessions, ThreadOpened } from "@switch/agent"
import type { Host, Machine } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "overflow-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const HOUR = 3_600_000
const codexBack = Date.now() + HOUR
/** Each thread's model as it was opened. */
const modelsRead = defineRead("test/overflow/models", (db) =>
  db
    .query<{ m: string }, []>(
      "SELECT json_extract(payload, '$.thread') || ' ' || json_extract(payload, '$.model') AS m FROM events WHERE json_extract(payload, '$.model') IS NOT NULL AND json_extract(payload, '$.thread') LIKE 'task-%'",
    )
    .all()
    .map((r) => r.m),
)
const SPACE = ThreadId.make("space:test")

const opened: Incoming = {
  id: EventId.make(`open:${SPACE}`),
  type: ThreadOpened.type,
  source: "agent",
  payload: {
    thread: SPACE,
    parent: null,
    title: "Space",
    cwd: dir,
    model: "heavy",
    permissions: { tools: [], mode: "dontAsk", delegate: true },
  },
}

/**
 * Words sent with a Claude account ("a") at its limit and a Codex one ("x"): the command line the
 * turn started with, or the NoHost it waited on.
 */
const sent = async (
  file: string,
  overflow: Subscription | null,
  run?: (s: Sessions["Service"]) => Effect.Effect<unknown, unknown>,
  codexLimited = false,
) => {
  const spawned: string[][] = []
  const models: string[] = []
  const machine: Machine = {
    id: "box",
    home: dir,
    provides: ["always-on"],
    env: {},
    spawn: (argv) =>
      Effect.suspend(() => {
        spawned.push([...argv])
        return Effect.die(new Error("no processes here"))
      }),
    writeFile: () => Effect.void,
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(dir),
    reap: Effect.succeed(0),
  }
  const hosts: Host[] = [
    { id: "a", machine },
    { id: "x", machine, provider: "codex" },
  ]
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
    overflow: Effect.succeed(overflow),
    share: Effect.succeed({ fraction: 1, until: Date.now() + HOUR, model: "astra" }),
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer(hosts))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const exit = await runtime.runPromiseExit(
      Effect.gen(function* sending() {
        if (run !== undefined) {
          if (codexLimited) {
            yield* (yield* Hosts).limit("x", Date.now() + HOUR)
          }
          yield* Effect.orDie((yield* Brain).ingest([opened]))
          yield* Effect.exit(run(yield* Sessions))
          models.push(...(yield* (yield* Brain).read(modelsRead)))
          return null
        }
        yield* (yield* Hosts).limit("a", Date.now() + 2 * HOUR)
        if (codexLimited) {
          yield* (yield* Hosts).limit("x", codexBack)
        }
        yield* Effect.orDie((yield* Brain).ingest([opened]))
        return yield* (yield* Sessions).send(SPACE, "hello")
      }),
    )
    const failed = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : null
    return {
      models,
      spawned,
      limited: failed?._tag === "Some" && "limited" in failed.value ? failed.value.limited : null,
      resetAt: failed?._tag === "Some" && "resetAt" in failed.value ? failed.value.resetAt : null,
    }
  } finally {
    await runtime.dispose()
  }
}

test("every Claude account at its limit: the turn starts on Codex instead", async () => {
  const { spawned } = await sent("overflow.db", "codex")
  expect(spawned.length).toBeGreaterThan(0)
  expect(spawned.every((argv) => argv.some((a) => a.includes("codex")))).toBe(true)
})

test("overflow off: it waits on the limit, nothing started", async () => {
  const { spawned, limited } = await sent("off.db", null)
  expect(spawned).toEqual([])
  expect(limited).toBe(true)
})

const task = (s: Sessions["Service"]) =>
  s.delegate(SPACE, {
    task: "write the thing",
    title: "Thing",
    clientRequestId: "one",
    tools: null,
    mode: null,
    delegate: null,
    cwd: null,
    separate: null,
    space: null,
    bypassed: null,
    updates: false,
    model: null,
  })

test("in the task share, a task that names no model runs on the share's model", async () => {
  const { models } = await sent("share.db", "codex", task)
  expect(models.map((m) => m.split(" ")[1])).toContain("astra")
})

test("the share goes only where an account has room: else the heavy tier", async () => {
  const { models } = await sent("share-full.db", "codex", task, true)
  expect(models.map((m) => m.split(" ")[1])).toContain("heavy")
  expect(models.map((m) => m.split(" ")[1])).not.toContain("astra")
})

test("the overflow at its limit too: it waits for whichever account comes back first", async () => {
  const { spawned, limited, resetAt } = await sent("both.db", "codex", undefined, true)
  expect(spawned).toEqual([])
  expect({ limited, resetAt }).toEqual({ limited: true, resetAt: codexBack })
})
