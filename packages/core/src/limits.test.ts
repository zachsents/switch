// "Every subscription is at its usage limit" only when it is. Nov 30: words sent seconds after a
// deploy restarted the core, before any machine had linked back in, were told every subscription
// was at its limit; a host took them seconds later.
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ThreadId } from "@switch/brain"
import type { Incoming } from "@switch/brain"

import { agentConfig, Hosts, Sessions, ThreadOpened } from "@switch/agent"
import type { Host, Machine } from "@switch/agent"

const dir = mkdtempSync(path.join(tmpdir(), "limits-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const machine: Machine = {
  id: "box",
  home: dir,
  provides: ["always-on"],
  env: {},
  spawn: () => Effect.die(new Error("no processes here")),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(null),
  reap: Effect.succeed(0),
}
const host = (id: string): Host => ({ id, machine })
const HOUR = 3_600_000

const noHost = (hosts: Hosts["Service"]) => Effect.flip(hosts.pick(null, "claude"))

test("one account at its limit fails over to one with room", async () => {
  const later = Date.now() + HOUR
  const picked = await Effect.runPromise(
    Effect.gen(function* picking() {
      const hosts = yield* Hosts
      yield* hosts.limit("a", later)
      return (yield* hosts.pick(null, "claude")).id
    }).pipe(Effect.provide(Hosts.layer([host("a"), host("b")]))),
  )
  expect(picked).toBe("b")
})

test("no host linked in yet isn't a usage limit", async () => {
  const e = await Effect.runPromise(
    Effect.gen(function* picking() {
      return yield* noHost(yield* Hosts)
    }).pipe(Effect.provide(Hosts.layer([]))),
  )
  expect({ limited: e.limited, resetAt: e.resetAt }).toEqual({ limited: false, resetAt: null })
})

test("a signed-out login alone isn't a usage limit", async () => {
  const e = await Effect.runPromise(
    Effect.gen(function* picking() {
      const hosts = yield* Hosts
      yield* hosts.limit("a", Date.now() + HOUR, "signed out")
      return yield* noHost(hosts)
    }).pipe(Effect.provide(Hosts.layer([host("a")]))),
  )
  expect(e.limited).toBe(false)
})

test("every account at its limit is, with the soonest reset", async () => {
  const soon = Date.now() + HOUR
  const e = await Effect.runPromise(
    Effect.gen(function* picking() {
      const hosts = yield* Hosts
      yield* hosts.limit("a", soon + HOUR)
      yield* hosts.limit("b", soon)
      return yield* noHost(hosts)
    }).pipe(Effect.provide(Hosts.layer([host("a"), host("b")]))),
  )
  expect({ limited: e.limited, resetAt: e.resetAt }).toEqual({ limited: true, resetAt: soon })
})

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

/** A core on a fresh brain with `initial` hosts, `limit` applied: the words sent, and what they're told. */
const sent = async (
  file: string,
  initial: readonly Host[],
  limit: (h: Hosts["Service"]) => Effect.Effect<void>,
) => {
  const told: string[] = []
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
    waiting: (_thread, _resetAt, _partway, key) => Effect.sync(() => told.push(key)),
  }).pipe(Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer(initial))))
  const runtime = ManagedRuntime.make(sessions)
  try {
    const e = await runtime.runPromise(
      Effect.gen(function* sending() {
        yield* limit(yield* Hosts)
        yield* Effect.orDie((yield* Brain).ingest([opened]))
        return yield* Effect.flip(
          Effect.catchTag(
            (yield* Sessions).send(SPACE, "would a bank account help?"),
            "Rejected",
            Effect.die,
          ),
        )
      }),
    )
    return { limited: e.limited, told }
  } finally {
    await runtime.dispose()
  }
}

test("words sent before any machine links back in wait without a limit notice", async () => {
  expect(await sent("restart.db", [], () => Effect.void)).toEqual({ limited: false, told: [] })
})

test("every account just found at its limit isn't told yet: a machine linking in may take it", async () => {
  expect(await sent("limited.db", [host("a")], (h) => h.limit("a", Date.now() + HOUR))).toEqual({
    limited: true,
    told: [],
  })
})
