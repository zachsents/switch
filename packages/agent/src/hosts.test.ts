// Dec 8: a laptop's host took every turn once the always-on one was gone, and each time the laptop
// idle-slept its link went quiet: turns placed there waited minutes, and running ones were cut.
// A machine not heard gets no new turn, and one with turns running is held awake until they end.
import { expect, test } from "bun:test"
import { Effect } from "effect"

import { Hosts } from "./hosts.ts"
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

// Dec 8: with both Macs asleep, triage and reflection failed "No login is linked in" for a quarter
// of an hour, the core's own logins on its no-turns server left out.
const completing = (eligible: ReadonlySet<string>, onServer = true) =>
  Effect.gen(function* pick() {
    const h = yield* Hosts
    return yield* h.pick(null, undefined, undefined, undefined, eligible, onServer)
  })

// Dec 25: on a Mac short of memory a completion took 50 to 90 s to start, and triage waited on it.
test("completions run on the core's server, a few at a time, then on another machine", async () => {
  const heard = { on: true }
  const mac = machine("mac", ["always-on"], heard)
  const server = machine("server", ["always-on", "no-turns", "service-only"], { on: true })
  const hosts = [hostOn("a", mac.m), hostOn("s", server.m)]
  const both = new Set(["a", "s"])
  const got = await run(
    Effect.gen(function* placing() {
      const h = yield* Hosts
      const one = yield* completing(both)
      yield* h.begin(one.id)
      // Placed, its turn not begun yet: it counts.
      const two = yield* completing(both)
      const three = yield* completing(both)
      yield* h.begin(two.id)
      const four = yield* completing(both)
      yield* h.end(one.id)
      const five = yield* completing(both)
      yield* h.end(two.id)
      // Reflection, memory and the like never go there, room or not.
      const other = yield* completing(both, false)
      const turn = yield* picking(null)
      return [one, two, three, four, five, other, turn].map((x) => x.id)
    }),
    hosts,
  )
  expect(got._tag === "Success" && got.success).toEqual(["s", "s", "a", "a", "s", "a", "a"])
})

test("with no other machine heard, the server takes completions to its cap and no turn", async () => {
  const mac = machine("mac", ["always-on"], { on: false })
  const server = machine("server", ["always-on", "no-turns", "service-only"], { on: true })
  const hosts = [hostOn("a", mac.m), hostOn("s", server.m)]
  const both = new Set(["a", "s"])
  const got = await run(
    Effect.gen(function* placing() {
      const one = yield* completing(both)
      const two = yield* completing(both)
      const three = yield* Effect.result(completing(both))
      return [one.id, two.id, three._tag]
    }),
    hosts,
  )
  expect(got._tag === "Success" && got.success).toEqual(["s", "s", "Failure"])
  const turn = await run(picking(null), hosts)
  expect(turn._tag).toBe("Failure")
})
