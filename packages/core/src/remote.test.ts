// A host the core hasn't heard for QUIET_MS (its Mac asleep) is no place for a new turn; and its
// host hears when turns run there, to hold its Mac awake (agent hosts.ts, awake.ts).
import { expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"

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

test("an urgent spawn tells its host to run it unclamped; others go as before", async () => {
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
  await Effect.runPromise(r.machine.spawn(["security", "-i"], { cwd: "/", env: {}, urgent: true }))
  await Effect.runPromise(r.machine.spawn(["claude"], { cwd: "/", env: {} }))
  const spawns = sent.filter((m) => m.t === "spawn")
  expect(spawns.map((m) => m.urgent)).toEqual([true, undefined])
})

test("a slow file answer says how long its host held it", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {})
  let r: ReturnType<typeof remoteMachine> | null = null
  r = remoteMachine(
    {
      send: (m) => {
        if (m.t === "fs") {
          const { id } = m
          setTimeout(() => {
            r?.route({ t: "fsDone", id, value: true, held: 3 })
          }, 30)
        }
      },
      receive: Stream.empty,
    },
    { ...about, slowAskMs: 10 },
  )
  expect(await Effect.runPromise(r.machine.exists("/x"))).toBe(true)
  const said = warn.mock.calls.map((c) => String(c[0]))
  warn.mockRestore()
  expect(
    said.some((l) => /^slow ask: exists on laptop 0\.\d s, held by the host 0\.0 s$/u.test(l)),
  ).toBe(true)
})
