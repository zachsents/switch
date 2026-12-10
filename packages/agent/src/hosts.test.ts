// Dec 8: a laptop's host took every turn once the always-on one was gone, and each time the laptop
// idle-slept its link went quiet: turns placed there waited minutes, and running ones were cut.
// A machine not heard gets no new turn, and one with turns running is held awake until they end.
import { expect, test } from "bun:test"
import { Effect } from "effect"

import { Hosts, NoHost, launched, yielding } from "./hosts.ts"
import type { Host, Machine } from "./hosts.ts"

const machine = (id: string, provides: readonly string[], heard: { on: boolean }) => {
  const said: boolean[] = []
  const m: Machine = {
    id,
    home: "/",
    provides,
    env: {},
    spawn: () => Effect.die(new Error("not here")),
    writeFile: () => Effect.void,
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(null),
    reap: Effect.succeed(0),
    reachable: () => heard.on,
    awake: (on) => {
      said.push(on)
    },
  }
  return { m, said }
}

const picking = (prefer: string | null) =>
  Effect.gen(function* pick() {
    const h = yield* Hosts
    return yield* h.pick(prefer)
  })

const hostOn = (id: string, m: Machine): Host => ({ id, machine: m, account: id })

const run = async <A, E>(f: Effect.Effect<A, E, Hosts>, hosts: readonly Host[]) => {
  const r = await Effect.runPromise(Effect.provide(Effect.result(f), Hosts.layer(hosts)))
  return r
}

test("a quiet machine gets no new turn while another is heard", async () => {
  const air = { on: false }
  const desk = { on: true }
  const laptop = machine("laptop", ["laptop"], air)
  const desktop = machine("desktop", ["personal"], desk)
  const hosts = [hostOn("a", laptop.m), hostOn("b", desktop.m)]
  // The laptop ranks before the user's own machine, and is the thread's warm host: still skipped.
  const r = await run(picking("a"), hosts)
  expect(r._tag).toBe("Success")
  if (r._tag === "Success") {
    expect(r.success.id).toBe("b")
  }
  air.on = true
  const back = await run(picking("a"), hosts)
  expect(back._tag === "Success" && back.success.id).toBe("a")
})

test("only quiet machines left: no host, naming them", async () => {
  const laptop = machine("laptop", ["laptop"], { on: false })
  const server = machine("server", ["no-turns"], { on: true })
  const r = await run(picking(null), [hostOn("a", laptop.m), hostOn("s", server.m)])
  expect(r._tag).toBe("Failure")
  if (r._tag === "Failure") {
    expect(r.failure).toBeInstanceOf(NoHost)
    expect(r.failure.unreachable).toEqual(["laptop"])
  }
})

test("a machine limited, not quiet, names none unreachable", async () => {
  const laptop = machine("laptop", ["laptop"], { on: true })
  const r = await run(
    Effect.gen(function* limited() {
      const h = yield* Hosts
      yield* h.limit("a", Date.now() + 60_000)
      return yield* h.pick(null)
    }),
    [hostOn("a", laptop.m)],
  )
  expect(r._tag === "Failure" && r.failure.unreachable).toEqual([])
})

test("held awake from its first turn to its last", async () => {
  const laptop = machine("laptop", ["laptop"], { on: true })
  await run(
    Effect.gen(function* turns() {
      const h = yield* Hosts
      yield* h.begin("a")
      yield* h.begin("b")
      yield* h.end("a")
      expect(laptop.said).toEqual([true])
      yield* h.end("b")
    }),
    [hostOn("a", laptop.m), hostOn("b", laptop.m)],
  )
  expect(laptop.said).toEqual([true, false])
})

test("linked again with a turn still running: held awake again", async () => {
  const before = machine("laptop", ["laptop"], { on: true })
  const after = machine("laptop", ["laptop"], { on: true })
  await run(
    Effect.gen(function* relinked() {
      const h = yield* Hosts
      yield* h.attach(before.m, [hostOn("a", before.m)])
      yield* h.begin("a")
      yield* h.attach(after.m, [hostOn("a", after.m)])
      yield* h.end("a")
    }),
    [],
  )
  expect(before.said).toEqual([true])
  expect(after.said).toEqual([true, false])
})

// Dec 8: with both Macs asleep, triage and reflection failed "No login is linked in" for a quarter
// of an hour, the core's own logins on its no-turns server left out.
const completing = (eligible: ReadonlySet<string>) =>
  Effect.gen(function* pick() {
    const h = yield* Hosts
    return yield* h.pick(null, undefined, undefined, undefined, eligible)
  })

test("a completion runs on the no-turns server only when no other machine is heard", async () => {
  const heard = { on: false }
  const laptop = machine("laptop", ["laptop"], heard)
  const server = machine("server", ["always-on", "no-turns"], { on: true })
  const hosts = [hostOn("a", laptop.m), hostOn("s", server.m)]
  const both = new Set(["a", "s"])
  const asleep = await run(completing(both), hosts)
  expect(asleep._tag === "Success" && asleep.success.id).toBe("s")
  heard.on = true
  const awake = await run(completing(both), hosts)
  expect(awake._tag === "Success" && awake.success.id).toBe("a")
  heard.on = false
  const turn = await run(picking(null), hosts)
  expect(turn._tag).toBe("Failure")
})

test("an urgent spawn runs as it is, the rest clamped to utility on a Mac", () => {
  expect(launched(["security", "-i"], true)).toEqual(["security", "-i"])
  expect(launched(["claude"], false)).toEqual(yielding(["claude"]))
})
