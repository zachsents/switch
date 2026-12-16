import { Effect, Layer } from "effect"
import { AppEvents, Models, serveStdio } from "switch-ext-kit"

import { app, beat } from "./app.ts"

const events = Layer.effect(
  AppEvents,
  Effect.gen(function* passing() {
    return yield* AppEvents
  }),
)
await serveStdio(
  app,
  Layer.mergeAll(events, Models.layer, Layer.effectDiscard(Effect.forkScoped(beat))),
)
