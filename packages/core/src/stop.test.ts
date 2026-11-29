// A task paused for an update and then stopped (the apps' Stop, or its parent's task_cancel, which
// stops it the same way) ends there: no core after it carries it on.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ThreadId, TurnId } from "@switch/brain"
import type { Incoming } from "@switch/brain"

import {
  agentConfig,
  Hosts,
  PAUSED,
  Sessions,
  STOPPED,
  ThreadOpened,
  TurnEnded,
  TurnStarted,
} from "@switch/agent"
import type { SessionsShape } from "@switch/agent"

import { steerConfig } from "./steer.ts"
import { turnSpans } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "stop-paused-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const PARENT = ThreadId.make("space:test")
const permissions = { tools: [], mode: "dontAsk", delegate: true } as const

const incoming = (id: string, type: string, payload: unknown): Incoming => ({
  id: EventId.make(id),
  type,
  source: "agent",
  payload,
})

/** A task whose turn the deploy paused: running in the record, its turn ended as paused. */
const paused = (task: ThreadId) => {
  const turn = TurnId.make(`${task}-turn`)
  return [
    incoming(`open:${task}`, ThreadOpened.type, {
      thread: task,
      parent: PARENT,
      title: "Task",
      cwd: dir,
      model: "heavy",
      permissions,
    }),
    incoming(`${turn}:start`, TurnStarted.type, {
      thread: task,
      turn,
      host: "gone",
      session: "s",
      text: "work",
      delta: "",
    }),
    incoming(`${turn}:end`, TurnEnded.type, {
      thread: task,
      turn,
      status: "interrupted",
      result: PAUSED,
      replies: [],
      resetAt: null,
      costUsd: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      context: 0,
      ms: 0,
    }),
  ]
}

/** One core's run on the brain at `file`: it recovers what the run before left, then `body`. */
const core = async (
  file: string,
  body: (sessions: SessionsShape, brain: Brain["Service"]) => Effect.Effect<void>,
) => {
  const brain = Brain.layer({
    path: file,
    events: [...agentConfig.events, ...steerConfig.events],
    projections: [...agentConfig.projections, turnSpans],
    commands: [...agentConfig.commands, ...steerConfig.commands],
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([]))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    await runtime.runPromise(
      Effect.gen(function* running() {
        yield* body(yield* Sessions, yield* Brain)
      }),
    )
  } finally {
    await runtime.dispose()
  }
}

const state = (file: string, task: ThreadId) => {
  const db = new Database(file, { readonly: true })
  const row = db
    .query<{ status: string; result: string }, [string]>(
      "SELECT status, result FROM threads WHERE thread = ?",
    )
    .get(task)
  const waits = db
    .query<{ n: number }, [string]>("SELECT count(*) AS n FROM thread_waiting WHERE thread = ?")
    .get(task)
  db.close()
  return { ...row, waiting: waits?.n ?? 0 }
}

const seed = async (file: string, task: ThreadId) => {
  await core(file, (_, brain) =>
    Effect.gen(function* seeding() {
      yield* brain.ingest([
        incoming(`open:${PARENT}`, ThreadOpened.type, {
          thread: PARENT,
          parent: null,
          title: "Space",
          cwd: dir,
          model: "heavy",
          permissions,
        }),
      ])
      yield* brain.ingest(paused(task))
    }).pipe(Effect.orDie),
  )
}

test("a paused task the apps stop never resumes", async () => {
  const file = path.join(dir, "apps.db")
  const task = ThreadId.make("task-apps")
  await seed(file, task)
  // The desktop's or the iPhone's Stop, as the core that paused it goes.
  await core(file, (_, brain) =>
    Effect.orDie(
      brain.dispatch({
        id: "stop",
        type: "thread.stop",
        source: "test",
        payload: { thread: task },
      }),
    ),
  )
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
  await core(file, () => Effect.void)
  await core(file, () => Effect.void)
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
})

test("a paused task stopped before the next core carries it on never resumes", async () => {
  const file = path.join(dir, "before.db")
  const task = ThreadId.make("task-before")
  await seed(file, task)
  // The core that paused it stops it as it goes.
  await core(file, (sessions) => sessions.stop(task))
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
  // The next core, and one after it, find nothing to carry on.
  await core(file, () => Effect.void)
  await core(file, () => Effect.void)
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
})

test("a paused task stopped once its carry-on waits never resumes", async () => {
  const file = path.join(dir, "after.db")
  const task = ThreadId.make("task-after")
  await seed(file, task)
  // The next core recovers its carry-on (no host takes it yet), then it's stopped.
  await core(file, (sessions) =>
    Effect.gen(function* stopping() {
      expect(state(file, task)).toEqual({ status: "running", result: PAUSED, waiting: 1 })
      yield* sessions.stop(task)
    }),
  )
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
  await core(file, () => Effect.void)
  expect(state(file, task)).toEqual({ status: "interrupted", result: STOPPED, waiting: 0 })
})
