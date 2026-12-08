// A host the core hasn't heard for QUIET_MS (its Mac asleep) is no place for a new turn; and its
// host hears when turns run there, to hold its Mac awake (agent hosts.ts, awake.ts).
import { expect, test } from "bun:test"
import { Stream } from "effect"

import { QUIET_MS } from "./link.ts"
import type { ToHost } from "./link.ts"
import { remoteMachine } from "./remote.ts"

const about = { id: "laptop", home: "/", provides: ["laptop"], env: {} }

test("reachable while heard, not once quiet", () => {
  let heard = Date.now()
  const r = remoteMachine({ send: () => {}, receive: Stream.empty, heard: () => heard }, about)
  expect(r.machine.reachable?.()).toBe(true)
  heard = Date.now() - QUIET_MS - 1
  expect(r.machine.reachable?.()).toBe(false)
})

test("a link that's never quiet is always reachable", () => {
  const r = remoteMachine({ send: () => {}, receive: Stream.empty }, about)
  expect(r.machine.reachable?.()).toBe(true)
})

test("awake goes to its host", () => {
  const sent: ToHost[] = []
  const r = remoteMachine(
    {
      send: (m) => {
        sent.push(m)
      },
      receive: Stream.empty,
    },
    about,
  )
  r.machine.awake?.(true)
  r.machine.awake?.(false)
  expect(sent).toEqual([
    { t: "awake", on: true },
    { t: "awake", on: false },
  ])
})
