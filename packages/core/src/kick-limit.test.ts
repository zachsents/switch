// One thread's wake never holds up another's. Dec 25: a task's program stopped answering as an
// expectation woke it, the pass over every watch waited on that wake, and nothing waiting on an
// event woke on any space for 93 minutes; nobody was told.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { ThreadOpened } from "@switch/agent"
import { expectationWorker } from "@switch/autonomy"
import type { ExpectConfig } from "@switch/autonomy"
import { Brain, EventId, HOME, ThreadId } from "@switch/brain"
import type { BrainShape, Incoming } from "@switch/brain"
import { JotAsked } from "@switch/gateway"
import { Effect, Layer } from "effect"

import { threadOf } from "./context.ts"
import { brainParts } from "./server.ts"

const dir = mkdtempSync(path.join(tmpdir(), "kick-limit-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const incoming = (id: string, type: string, payload: unknown): Incoming => ({
  id: EventId.make(id),
  type,
  source: "test",
  payload,
})

const opened = (thread: ThreadId) =>
  incoming(`open:${thread}`, ThreadOpened.type, {
    thread,
    parent: null,
    title: thread,
    cwd: dir,
    model: "heavy",
    permissions: { tools: [], mode: "dontAsk", delegate: false },
  })

/** `thread`'s watch for the ask `call`. */
const watch = (thread: ThreadId, call: string) =>
  incoming(`set:${thread}:${call}`, "expectation.set", {
    id: `x-${thread}-${call}`,
    space: "home",
    thread,
    what: `answer ${call}`,
    otherwise: "",
    when: {
      from: "events",
      where: [
        { field: "type", op: "==", value: JotAsked.type },
        { field: "payload.call", op: "==", value: call },
      ],
    },
  })

const asked = (call: string) =>
  incoming(`asked:${call}`, JotAsked.type, {
    call,
    widget: { app: "brain", name: "abc" },
    key: "brain/abc",
    space: "home",
    view: "n2",
    action: "go",
    text: `asked ${call}`,
  })

/** The worker on the brain at `file`, `body` beside it; `seen` stands between it and the brain. */
const worker = async (
  file: string,
  config: Omit<ExpectConfig, "threadOf">,
  body: (brain: BrainShape) => Effect.Effect<void, unknown>,
  seen: (brain: BrainShape) => BrainShape = (brain) => brain,
) => {
  const layer = Brain.layer({
    path: file,
    events: brainParts.flatMap((p) => p.events),
    projections: brainParts.flatMap((p) => p.projections),
    commands: brainParts.flatMap((p) => p.commands),
  })
  await Effect.runPromise(
    Effect.gen(function* working() {
      const brain = yield* Brain
      yield* Effect.forkScoped(
        Effect.provideService(expectationWorker({ threadOf, ...config }), Brain, seen(brain)),
      )
      // It reads on from where the log stands as it starts.
      yield* Effect.sleep(300)
      yield* body(brain)
    }).pipe(Effect.provide(Layer.fresh(layer)), Effect.scoped),
  )
}

const rows = <T>(file: string, sql: string) => {
  const db = new Database(file, { readonly: true })
  try {
    return db.query<T, []>(sql).all()
  } finally {
    db.close()
  }
}

const until = (done: () => boolean, tries = 150): Effect.Effect<void> =>
  Effect.suspend(() =>
    done() || tries === 0 ? Effect.void : Effect.andThen(Effect.sleep(100), until(done, tries - 1)),
  )

const STUCK = ThreadId.make("task-stuck")
const NEXT = ThreadId.make("task-next")
const LATER = ThreadId.make("task-later")

test("a kick that never answers holds up no other wake, and no wake is lost or given twice", async () => {
  const file = path.join(dir, "kicks.db")
  const kicked: string[] = []
  let letGo = 0
  await worker(
    file,
    {
      kickMs: 500,
      kick: (thread) =>
        Effect.suspend(() => {
          kicked.push(thread)
          return thread === STUCK
            ? Effect.onInterrupt(Effect.never, () =>
                Effect.sync(() => {
                  letGo += 1
                }),
              )
            : Effect.void
        }),
    },
    (brain) =>
      Effect.gen(function* watching() {
        yield* brain.ingest([STUCK, NEXT, LATER].map(opened))
        yield* brain.ingest([watch(STUCK, "a"), watch(NEXT, "a"), watch(LATER, "b")])
        yield* brain.ingest([asked("a")])
        yield* until(() => kicked.includes(NEXT))
        // A pass after it finds what lands meanwhile.
        yield* brain.ingest([asked("b")])
        yield* until(() => kicked.includes(LATER) && letGo > 0)
      }),
  )
  expect(kicked.toSorted()).toEqual([LATER, NEXT, STUCK])
  expect(letGo).toBe(1)

  // The next core: what never started waits still, and nothing is woken again.
  const again: string[] = []
  await worker(
    file,
    {
      kick: (thread) =>
        Effect.sync(() => {
          again.push(thread)
        }),
    },
    () => Effect.sleep(4000),
  )
  expect(again).toEqual([])
  expect(
    rows<{ thread: string }>(file, "SELECT thread FROM thread_waiting ORDER BY thread"),
  ).toEqual([{ thread: LATER }, { thread: NEXT }, { thread: STUCK }])
  expect(
    rows<{ n: number }>(file, "SELECT count(*) AS n FROM events WHERE type = 'expectation.woke'"),
  ).toEqual([{ n: 3 }])
}, 40_000)

test("watches that stand still while events land raise a surprise that names them, until they move", async () => {
  const file = path.join(dir, "still.db")
  const kicked: string[] = []
  const held = Promise.withResolvers<null>()
  let stuck = true
  const surprise = () =>
    rows<{ status: string; text: string }>(
      file,
      "SELECT status, text FROM surprises WHERE id = 'still:expect-watches'",
    ).at(0)
  await worker(
    file,
    {
      stillMs: 5000,
      kick: (thread) =>
        Effect.sync(() => {
          kicked.push(thread)
        }),
    },
    (brain) =>
      Effect.gen(function* standing() {
        yield* brain.ingest([opened(NEXT), watch(NEXT, "a")])
        // Up to date and nothing landing: that's no standing still.
        yield* Effect.sleep(11_000)
        expect(surprise()).toBeUndefined()
        yield* brain.ingest([asked("a")])
        yield* until(() => surprise() !== undefined)
        expect(surprise()?.status).toBe("open")
        expect(surprise()?.text).toContain("expect-watches")
        // Its space's work hears it, though the watches themselves can't move: just after it's recorded.
        yield* until(() => kicked.length > 0)
        expect(kicked).toEqual([threadOf(HOME)])
        stuck = false
        held.resolve(null)
        yield* until(() => surprise()?.status !== "open")
        expect(surprise()?.status).not.toBe("open")
        expect(kicked).toContain(NEXT)
      }),
    // A pass that waits on something that never comes.
    (brain) => ({
      ...brain,
      query: (q, priority) =>
        stuck
          ? Effect.andThen(
              Effect.promise(async () => await held.promise),
              brain.query(q, priority),
            )
          : brain.query(q, priority),
    }),
  )
}, 60_000)
