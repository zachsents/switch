// A turn a restart cuts off carries on with what started it. Nov 30: a triage wake (an email that
// needed the user) was cut 46 s in, before its session read it; the carry-on heard only "your last
// turn was cut off", found nothing to do, and the email was never raised.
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
  Sessions,
  ThreadOpened,
  TurnInjected,
  TurnStarted,
} from "@switch/agent"
import type { Host, Machine, Proc, SessionsShape } from "@switch/agent"

import { turnSpans } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "carry-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const SPACE = ThreadId.make("space:test")
const permissions = { tools: [], mode: "dontAsk", delegate: false } as const

const incoming = (id: string, type: string, payload: unknown): Incoming => ({
  id: EventId.make(id),
  type,
  source: "agent",
  payload,
})

/** A Claude Code that never answers: what it's sent is kept in `sent`. */
const machine = (sent: string[]): Machine => ({
  id: "box",
  home: dir,
  provides: ["always-on"],
  env: {},
  spawn: () =>
    Effect.sync((): Proc => {
      const exited = Promise.withResolvers<number>()
      const out = new TransformStream<Uint8Array, Uint8Array>()
      const err = new TransformStream<Uint8Array, Uint8Array>()
      const outs = [out.writable.getWriter(), err.writable.getWriter()]
      // An interrupt it never answers: the core kills it, and its output ends as it goes.
      const kill = () => {
        for (const w of outs) {
          w.close().catch(() => null)
        }
        exited.resolve(137)
      }
      return {
        pid: 1,
        write: (line) => {
          sent.push(line)
        },
        end: () => {},
        stdout: out.readable,
        stderr: err.readable,
        exited: exited.promise,
        kill,
      }
    }),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

/** One core's run on the brain at `file`: it recovers what the run before left, then `body`. */
const core = async (
  file: string,
  hosts: readonly Host[],
  body: (sessions: SessionsShape, brain: Brain["Service"]) => Effect.Effect<void>,
) => {
  const brain = Brain.layer({
    path: file,
    events: agentConfig.events,
    projections: [...agentConfig.projections, turnSpans],
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer(hosts))))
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

const WAKE =
  "- OAuth verification for project demo needs action items addressed before review can continue. (seq 41)"

/** A space whose woken turn was running as the core went: no end in the record. */
const cut = (turn: TurnId, steps: readonly Incoming[]) => [
  incoming(`open:${SPACE}`, ThreadOpened.type, {
    thread: SPACE,
    parent: null,
    title: "Space",
    cwd: dir,
    model: "heavy",
    permissions,
  }),
  ...steps,
  incoming(`${turn}:start`, TurnStarted.type, {
    thread: SPACE,
    turn,
    host: "box",
    session: "s",
    text: "",
    delta: `<brain-delta>\n${WAKE}\n</brain-delta>`,
    wake: WAKE,
    sensed: true,
  }),
]

/** What the carry-on's session was sent, and its start's wake, after a restart and a host taking it. */
const carriedOn = async (file: string, seed: readonly Incoming[]) => {
  await core(file, [], (_, brain) => Effect.orDie(brain.ingest(seed)))
  const sent: string[] = []
  await core(file, [{ id: "box", machine: machine(sent) }], (sessions) => sessions.kick(SPACE))
  const db = new Database(file, { readonly: true })
  const starts = db
    .query<{ wake: string | null }, []>(
      "SELECT json_extract(payload, '$.wake') AS wake FROM events WHERE type = 'turn.started' ORDER BY seq",
    )
    .all()
  db.close()
  return { sent: sent.join("\n"), wake: starts.at(-1)?.wake ?? "", starts: starts.length }
}

test("a woken turn cut by a restart carries on with what woke it", async () => {
  const turn = TurnId.make("woken")
  const { sent, wake, starts } = await carriedOn(path.join(dir, "woken.db"), cut(turn, []))
  expect(starts).toBe(2)
  expect(wake).toContain("cut off when its host restarted")
  expect(wake).toContain(WAKE)
  expect(sent).toContain("OAuth verification for project demo")
  expect(sent).toContain("(seq 41)")
})

test("a wake that joined a turn, and one cut twice, still carry on", async () => {
  const turn = TurnId.make("joined")
  const file = path.join(dir, "joined.db")
  const joined = "- A text from a customer asking for a quote. (seq 52)"
  const { wake } = await carriedOn(file, [
    ...cut(turn, []),
    incoming(`${turn}:j`, TurnInjected.type, {
      thread: SPACE,
      turn,
      kind: "wake",
      text: `<brain-delta>\n${joined}\n</brain-delta>`,
      sensed: true,
    }),
  ])
  expect(wake).toContain(WAKE)
  expect(wake).toContain(joined)
  // Its carry-on cut again as the next core goes: the one after carries on with both wakes, once.
  const sent: string[] = []
  await core(file, [{ id: "box", machine: machine(sent) }], (sessions) => sessions.kick(SPACE))
  const db = new Database(file, { readonly: true })
  const last = db
    .query<{ wake: string }, []>(
      "SELECT json_extract(payload, '$.wake') AS wake FROM events WHERE type = 'turn.started' ORDER BY seq DESC LIMIT 1",
    )
    .get()
  const waiting = db
    .query<{ n: number }, []>("SELECT count(*) AS n FROM events WHERE type = 'thread.waiting'")
    .get()
  db.close()
  expect(waiting?.n).toBe(2)
  expect(last?.wake.split(WAKE).length).toBe(2)
  expect(last?.wake).toContain(joined)
  expect(sent.join("\n")).toContain("(seq 52)")
})

const TASK = ThreadId.make("task-restarts")

const starts = (file: string, thread: ThreadId) => {
  const db = new Database(file, { readonly: true })
  const rows = db
    .query<{ delta: string }, [string]>(
      `SELECT json_extract(payload, '$.delta') AS delta FROM events
       WHERE type = 'turn.started' AND json_extract(payload, '$.thread') = ? ORDER BY seq`,
    )
    .all(thread)
  const waiting = db
    .query<{ n: number }, [string]>("SELECT count(*) AS n FROM thread_waiting WHERE thread = ?")
    .get(thread)
  db.close()
  return { deltas: rows.map((r) => r.delta), waiting: waiting?.n ?? 0 }
}

/** A core with a host, stopped as a restart stops it once `body` is done: what it ran is cut. */
const restart = async (
  file: string,
  body: (sessions: SessionsShape) => Effect.Effect<void, unknown>,
) => {
  await core(file, [{ id: "box", machine: machine([]) }], (sessions) =>
    Effect.orDie(body(sessions)),
  )
}

test("a task cut by restarts, again and again, resumes once after each", async () => {
  const file = path.join(dir, "restarts.db")
  const words = "Slice the half-scale part on the Delta and post the card."
  await restart(file, (sessions) =>
    Effect.gen(function* starting() {
      yield* sessions.send(SPACE, "hi", {
        title: "Space",
        cwd: dir,
        permissions,
      })
    }),
  )
  await core(file, [], (_, brain) =>
    Effect.orDie(
      brain.ingest([
        incoming(`open:${TASK}`, ThreadOpened.type, {
          thread: TASK,
          parent: SPACE,
          title: "Task",
          cwd: dir,
          model: "heavy",
          permissions,
        }),
      ]),
    ),
  )
  // The task's turn runs as the core stops.
  await restart(file, (sessions) => Effect.asVoid(sessions.send(TASK, words)))
  expect(starts(file, TASK).deltas.length).toBe(1)
  // Five restarts in a row (a crash loop), each cutting the carry-on the last one started.
  const cutAgain = async (n: number): Promise<void> => {
    if (n > 6) {
      return
    }
    await restart(file, (sessions) => sessions.kick(TASK))
    const { deltas, waiting } = starts(file, TASK)
    expect(deltas.length).toBe(n)
    expect(waiting).toBe(0)
    expect(deltas.at(-1)).toContain("cut off when its host restarted")
    expect(deltas.at(-1)).toContain(words)
    await cutAgain(n + 1)
  }
  await cutAgain(2)
  // A deploy pauses it; the next core carries it on, once.
  await restart(file, (sessions) =>
    Effect.andThen(sessions.kick(TASK), Effect.andThen(sessions.pause, Effect.sleep("300 millis"))),
  )
  expect(starts(file, TASK).deltas.length).toBe(7)
  await restart(file, (sessions) => sessions.kick(TASK))
  const { deltas, waiting } = starts(file, TASK)
  expect(deltas.length).toBe(8)
  expect(waiting).toBe(0)
  // Cut again before anything takes it in: one carry-on waits, however often it's recovered.
  await core(file, [], () => Effect.void)
  await core(file, [], () => Effect.void)
  expect(starts(file, TASK)).toEqual({ deltas, waiting: 1 })
  expect(deltas.at(-1)).toContain("paused for an update")
  expect(deltas.at(-1)).toContain(words)
}, 60_000)
