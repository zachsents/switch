import { expect, test } from "bun:test"
import { Effect, Stream } from "effect"

import { outbound } from "./host.ts"
import type { ToCore } from "./link.ts"

const rpc = (n: number): ToCore => ({ t: "rpc", extension: "printers", run: 1, message: { n } })
const done = (id: string): ToCore => ({ t: "fsDone", id, value: "/x" })

test("a host's control messages go ahead of the bulk, each lane in its order", async () => {
  const heard = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* check() {
        const lanes = yield* outbound()
        lanes.offer(rpc(1))
        lanes.offer(rpc(2))
        lanes.offer(done("a"))
        lanes.offer(rpc(3))
        lanes.offer(done("b"))
        return yield* lanes.receive.pipe(Stream.take(5), Stream.runCollect)
      }),
    ),
  )
  expect([...heard].map((m) => m.t)).toEqual(["fsDone", "fsDone", "rpc", "rpc", "rpc"])
  expect(heard.map((m) => (m.t === "fsDone" ? m.id : ""))).toEqual(["a", "b", "", "", ""])
})

test("once split, the bulk goes by its own stream in its order, and control keeps the link's", async () => {
  const [control, bulk] = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* check() {
        const lanes = yield* outbound()
        lanes.offer(rpc(1))
        lanes.offer(done("a"))
        const own = lanes.split()
        lanes.offer(rpc(2))
        lanes.offer(done("b"))
        lanes.offer(rpc(3))
        const c = yield* lanes.receive.pipe(Stream.take(2), Stream.runCollect)
        const b = yield* own.pipe(Stream.take(3), Stream.runCollect)
        return [c, b] as const
      }),
    ),
  )
  expect(control.map((m) => (m.t === "fsDone" ? m.id : m.t))).toEqual(["a", "b"])
  expect(bulk.map((m) => (m.t === "rpc" ? m.message.n : m.t))).toEqual([1, 2, 3])
})
