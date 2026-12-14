import { expect, test } from "bun:test"
import { ClaudeCode, codex, Models } from "@switch/models"
import { Effect, Layer } from "effect"

import { preRead } from "./preread.ts"

test("only the Codex pre-read asks for low effort, without changing its input or regular triage", async () => {
  const calls: { readonly prompt: string; readonly effort?: string }[] = []
  const runner = Layer.succeed(ClaudeCode, {
    run: (request) => {
      calls.push(request)
      return Effect.succeed({ text: '{"text":"","title":"One title","parts":[]}', cost: 0, ms: 12 })
    },
  })
  const layer = Models.layer({
    ...codex,
    roles: { ...codex.roles, triage: codex.roles.turn },
  }).pipe(Layer.provide(runner))
  const read = await Effect.runPromise(
    Effect.gen(function* reading() {
      const out = yield* preRead("Hello", "dictated", { known: new Set<string>(), text: "context" })
      const models = yield* Models
      yield* models.complete("triage", "instructions", "regular")
      return out
    }).pipe(Effect.provide(layer)),
  )
  expect(read.text).toBe("Hello")
  expect(read.title).toBe("One title")
  expect(calls.map((c) => c.effort)).toEqual(["low", undefined])
  expect(calls[0]?.prompt).toBe("context\n\ndictated\n\nMessage:\nHello")
})
