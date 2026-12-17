import { expect, test } from "bun:test"
import { Effect, Fiber, Queue, Stream } from "effect"

import type { ToCore } from "./link.ts"
import { hostInbound } from "./runtime.ts"

const hello: ToCore = { t: "hello", machine: "m", os: "darwin", provides: [] }
const up = (extension: string): ToCore => ({ t: "up", extension, run: 1 })

/**
 * A host that links again took up the runs the host before it left (kept-runs.ts): it says each
 * one's `up` on its bulk socket as it says its hello on the link's own, and a core busy after its
 * restart reads both sockets' frames together. Dec 16 each `up` went ahead of the hello and was
 * lost: 18 extensions on two Macs never had a session again until restarted.
 */
const relink = (order: "bulk first" | "hello first" | "together") =>
  Effect.scoped(
    Effect.gen(function* relinking() {
      const frames = yield* Queue.unbounded<readonly ToCore[]>()
      const inbound = yield* hostInbound(Queue.take(frames))
      const heard = yield* Effect.forkChild(inbound.receive.pipe(Stream.take(4), Stream.runCollect))
      // The core's already listening when the host's frames come.
      yield* Effect.sleep(10)
      if (order === "hello first") {
        Queue.offerUnsafe(frames, [hello])
        yield* Effect.sleep(5)
        inbound.put([up("resin"), up("texts")])
      } else if (order === "bulk first") {
        inbound.put([up("resin"), up("texts")])
        yield* Effect.sleep(5)
        Queue.offerUnsafe(frames, [hello])
      } else {
        inbound.put([up("resin"), up("texts")])
        Queue.offerUnsafe(frames, [hello])
      }
      Queue.offerUnsafe(frames, [{ t: "beat" }])
      const all = yield* Fiber.join(heard)
      return all.map((m) => (m.t === "up" ? m.extension : m.t))
    }),
  )

for (const order of ["bulk first", "hello first", "together"] as const) {
  test(`a relinked host's adopted runs are up after its hello (${order})`, async () => {
    const heard = await Effect.runPromise(relink(order))
    expect(heard[0]).toBe("hello")
    expect(heard.filter((t) => t !== "beat")).toEqual(["hello", "resin", "texts"])
  })
}

test("the link's own socket ending ends what the core hears, after what came before it", async () => {
  const heard = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* ending() {
        let n = 0
        const inbound = yield* hostInbound(
          Effect.suspend(() => {
            n += 1
            return n === 1 ? Effect.succeed([hello]) : Effect.fail("closed")
          }),
        )
        inbound.put([up("resin")])
        return yield* inbound.receive.pipe(Stream.runCollect)
      }),
    ),
  )
  expect(heard.map((m) => m.t)).toEqual(["hello", "up"])
})
