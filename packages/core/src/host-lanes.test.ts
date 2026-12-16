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
