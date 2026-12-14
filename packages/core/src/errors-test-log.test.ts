// Error rows say what was thrown and where, not a wrapper's words.
import { expect, test } from "bun:test"
import { flushErrors, sendErrorsTo } from "@switch/brain"
import type { ErrorReport } from "@switch/brain"
import { Effect, Logger } from "effect"

import { failureLogger } from "./errors.ts"

const sink = () => {
  const sent: ErrorReport[] = []
  sendErrorsTo(
    (reports) => {
      sent.push(...reports)
      return true
    },
    { machine: "server-a", version: "dev" },
  )
  return sent
}

const logged = (surface: string) => Logger.layer([failureLogger(surface)])

class SdkError extends Error {
  override readonly name = "SdkError"
  readonly code = "CONNECTION_CLOSED"
}

const throwsDeep = () => {
  throw new SdkError("Connection closed")
}

const thrownLater = async () => {
  await Promise.resolve()
  throwsDeep()
}

test("an Effect.tryPromise failure logged records what was thrown, its stack and where", async () => {
  const sent = sink()
  await Effect.runPromise(
    Effect.tryPromise(thrownLater).pipe(
      Effect.tapError(Effect.logWarning),
      Effect.withSpan("link macos"),
      Effect.ignore,
      Effect.provide(logged("core")),
    ),
  )
  await Effect.runPromise(
    Effect.tryPromise(thrownLater).pipe(
      Effect.catchCause((cause) => Effect.logError("Couldn't link", cause)),
      Effect.withLogSpan("relink"),
      Effect.provide(logged("core")),
    ),
  )
  await flushErrors()
  const [bare, said] = sent
  expect(bare?.message).toBe(
    "UnknownError: An error occurred in Effect.tryPromise <- SdkError: Connection closed (CONNECTION_CLOSED) (in link macos)",
  )
  expect(bare?.stack).toContain("throwsDeep")
  expect(said?.message).toContain(
    "Couldn't link: UnknownError: An error occurred in Effect.tryPromise <- SdkError: Connection closed (CONNECTION_CLOSED)",
  )
  expect(said?.message).toContain("in relink")
  expect(said?.stack).toContain("throwsDeep")
})
