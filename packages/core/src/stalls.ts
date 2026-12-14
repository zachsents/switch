// The core's thread held: each time something held the event loop past a second (a sync read, a
// long parse), it's logged and kept as `core.stalled`, for reflection's measures (measures.ts).
import { Brain, defineEvent, EventId } from "@switch/brain"
import { Effect, Layer, Schema } from "effect"

import { stallSampler } from "./stall-sample.ts"

export const CoreStalled = defineEvent(
  "core.stalled",
  1,
  Schema.Struct({
    /** How long past its tick the loop came back. */
    ms: Schema.Number,
  }),
)

// No child arguments, environment, folder or traffic. Only the random request id and
// timings. Between pulls includes socket buffers and scheduling on both ends.
const delay = Schema.Struct({
  request: Schema.String,
  sent: Schema.Number,
  hostPulled: Schema.Number,
  hostWriting: Schema.Number,
  corePulled: Schema.Number,
  ms: Schema.Number,
  serializeMs: Schema.Number,
  sendQueueMs: Schema.Number,
  writeMs: Schema.NullOr(Schema.Number),
  hostDecodeMs: Schema.Number,
  hostQueueMs: Schema.Number,
  spawnMs: Schema.Number,
  ackQueueMs: Schema.Number,
  dispatchMs: Schema.Number,
  transitMs: Schema.Number,
})
export type SpawnDelay = typeof delay.Type
export const SpawnDelayed = defineEvent("core.spawn-delayed", 1, delay)

export const stallsConfig = { events: [CoreStalled, SpawnDelayed], projections: [], commands: [] }

const TICK_MS = 250
const STALL_MS = 1000

export const stallsWatch = Layer.effectDiscard(
  Effect.gen(function* watching() {
    const brain = yield* Brain
    const sample = stallSampler()
    yield* Effect.forkScoped(
      // periodic: a stall detector; a tick that comes back late is the only sign the loop was held.
      Effect.forever(
        Effect.gen(function* tick() {
          const last = performance.now()
          yield* Effect.sleep(`${TICK_MS} millis`)
          const now = performance.now()
          const late = Math.round(now - last - TICK_MS)
          if (late >= STALL_MS) {
            console.warn(`event loop stalled ${late} ms`)
            sample(late)
            yield* Effect.ignore(
              brain.ingest([
                {
                  id: EventId.make(`stalled:${Date.now()}`),
                  type: CoreStalled.type,
                  source: "core",
                  payload: { ms: late },
                },
              ]),
            )
          }
        }),
      ),
    )
  }),
)
