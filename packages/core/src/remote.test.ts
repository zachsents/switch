// A host the core hasn't heard for QUIET_MS (its Mac asleep) is no place for a new turn; and its
// host hears when turns run there, to hold its Mac awake (agent hosts.ts, awake.ts).
import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"

import { remoteMachine } from "./remote.ts"

const about = { id: "laptop", home: "/", provides: ["laptop"], env: {} }

test("an unanswered ask leaves it unreachable until it's heard again", async () => {
  let heard = Date.now() - 1000
  const r = remoteMachine(
    { send: () => {}, receive: Stream.empty, heard: () => heard },
    { ...about, fsMs: 20 },
  )
  expect(await Effect.runPromise(r.machine.realpath("/x"))).toBeNull()
  expect(r.machine.reachable?.()).toBe(false)
  heard = Date.now() + 1
  expect(r.machine.reachable?.()).toBe(true)
})
