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

import { agentConfig, Hosts, Sessions, ThreadOpened, TurnStarted } from "@switch/agent"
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

/** A Claude Code that never answers: what it's sent is kept in `sent`, its processes in `procs`. */
const machine = (sent: string[], procs: Proc[] = []): Machine => ({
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
      const proc: Proc = {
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
      procs.push(proc)
      return proc
    }),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

/**
 * One core's run on the brain at `file`: it recovers what the run before left, then `body`;
 * `stopping` once it was told to stop.
 */
const core = async (
  file: string,
  hosts: readonly Host[],
  body: (sessions: SessionsShape, brain: Brain["Service"]) => Effect.Effect<void>,
  stopping = () => false,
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
    stopping,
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

const opened = incoming(`open:${SPACE}`, ThreadOpened.type, {
  thread: SPACE,
  parent: null,
  title: "Space",
  cwd: dir,
  model: "heavy",
  permissions,
})

/** A space whose woken turn was running as the core went: no end in the record. */
const cut = (turn: TurnId, steps: readonly Incoming[]) => [
  opened,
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

/** How many of `type` the brain at `file` has. */
const count = (file: string, type: string) => {
  const db = new Database(file, { readonly: true })
  const n = db
    .query<{ n: number }, [string]>("SELECT count(*) AS n FROM events WHERE type = ?")
    .get(type)?.n
  db.close()
  return n
}

// A stop closes the links to the other machines before the sessions: until Dec 22, a turn was still
// started then, only to be cut, and one running there was taken as ended by its machine's going.
test("what's asked of a core that's stopping waits for the next one", async () => {
  const file = path.join(dir, "asked.db")
  const sent: string[] = []
  const hosts = [{ id: "box", machine: machine(sent) }]
  await core(
    file,
    hosts,
    (sessions, brain) =>
      Effect.gen(function* asking() {
        yield* Effect.orDie(brain.ingest([opened]))
        yield* Effect.ignore(sessions.send(SPACE, "is the kettle on?"))
      }),
    () => true,
  )
  expect(sent).toEqual([])
  await core(file, hosts, (sessions) => sessions.kick(SPACE))
  expect(sent.join("\n")).toContain("is the kettle on?")
})

test("a turn whose machine's link the stop closed carries on at the next one", async () => {
  const file = path.join(dir, "linked.db")
  const sent: string[] = []
  const procs: Proc[] = []
  const hosts = [{ id: "box", machine: machine(sent, procs) }]
  let stopping = false
  await core(
    file,
    hosts,
    (sessions, brain) =>
      Effect.gen(function* linking() {
        yield* Effect.orDie(brain.ingest([opened]))
        yield* Effect.orDie(sessions.send(SPACE, "is the kettle on?"))
        stopping = true
        for (const p of procs) {
          p.kill()
        }
        yield* Effect.sleep(100)
      }),
    () => stopping,
  )
  expect(count(file, "turn.ended")).toBe(0)
  await core(file, hosts, (sessions) => sessions.kick(SPACE))
  expect(count(file, TurnStarted.type)).toBe(2)
  expect(sent.at(-1)).toContain("is the kettle on?")
})
