import { Context, Effect, Layer } from "effect"

import { ModelError } from "./types.ts"
import type { Completion } from "./types.ts"

/**
 * Whether a completion may run on the core's own server: only what replies wait on, triage and the
 * reply checks. Any other (reflection, memory, a turn's model) stays on the other machines.
 */
export const OnServer: Context.Reference<boolean> = Context.Reference<boolean>(
  "switch/models/OnServer",
  { defaultValue: () => false },
)

/** Heavy models, on the user's Claude subscription through Claude Code. Sessions build this. */
export class ClaudeCode extends Context.Service<
  ClaudeCode,
  {
    readonly run: (request: {
      readonly model: string
      readonly account?: string
      readonly system: string
      readonly prompt: string
      readonly codexEffort?: "low"
    }) => Effect.Effect<Completion, ModelError>
  }
>()("switch/ClaudeCode") {
  static readonly stub = Layer.succeed(ClaudeCode, {
    run: () => Effect.fail(new ModelError({ reason: "Claude Code sessions not built" })),
  })
}
