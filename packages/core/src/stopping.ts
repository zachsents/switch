// The core stopping (a deploy's swap, a restart), said before any of it closes. From then on nothing
// new is begun: no turn starts, no connection's token is refreshed, and a host's link dropping is
// only the core's own doing. A request that waits is let go (auth.ts), as what it waits for can't
// come any more. What's being written is finished and saved.
//
// Dec 22, 05:57, a deploy's stop ran out the 30 s systemd gives it and was killed: one request was
// still open, waiting for a hosted build to end (`GET /runs/ended`, held up to 10 min), and nothing
// could end it. At 06:49 another held the stop 4 s, until its 10 min were over.
import { Context, Effect, Latch, Layer } from "effect"

/** Open once the core is stopping. */
export class Stopping extends Context.Service<Stopping, Latch.Latch>()("switch/Stopping") {
  static readonly layer = Layer.effect(Stopping, Latch.make())
  /** Around everything the core runs: built last, so it's what closes first. */
  static readonly first = Layer.effectDiscard(
    Effect.gen(function* telling() {
      const stopping = yield* Stopping
      yield* Effect.addFinalizer(() => stopping.open)
    }),
  )
}
