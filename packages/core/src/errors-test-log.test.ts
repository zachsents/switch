// The logger test hooks: POST /errors/test-log on the core and SIGUSR2 in a host log a deliberate
// error, which reaches the errors path through the failure logger marked a test.
import { expect, test } from "bun:test"
import { flushErrors, sendErrorsTo } from "@switch/brain"
import type { ErrorReport } from "@switch/brain"
import { Effect, Logger } from "effect"

import { needOf } from "./auth.ts"
import { testOnSignal } from "./daemon.ts"
import { COUNTED, failureLogger, logTestError } from "./errors.ts"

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

test("a test error logged reaches the errors path marked a test; a plain one doesn't", async () => {
  const sent = sink()
  await Effect.runPromise(
    Effect.andThen(logTestError("core"), Effect.logError("Plain failure")).pipe(
      Effect.provide(logged("core")),
    ),
  )
  await flushErrors()
  const marked = sent.find((r) =>
    r.message.startsWith(
      "Test failure: UnknownError: An error occurred in Effect.tryPromise <- Error: Test error from the core's logger <- Error: the cause it wraps",
    ),
  )
  expect(marked?.message).toContain("(in logger test)")
  expect(marked?.stack).toContain("errors.ts")
  expect(marked).toMatchObject({
    surface: "core",
    machine: "server-a",
    test: true,
  })
  expect(sent.find((r) => r.message === "Plain failure")?.test).toBeUndefined()
})

test("SIGUSR2 in a host logs a test error through its logger, while it runs", async () => {
  const sent = sink()
  await Effect.runPromise(
    Effect.scoped(
      Effect.andThen(
        testOnSignal,
        Effect.sync(() => process.emit("SIGUSR2", "SIGUSR2")).pipe(
          Effect.andThen(Effect.sleep("20 millis")),
        ),
      ),
    ).pipe(Effect.provide(logged("host"))),
  )
  expect(process.listenerCount("SIGUSR2")).toBe(0)
  await flushErrors()
  expect(
    sent.find((r) =>
      r.message.includes("Test error from the host's logger <- Error: the cause it wraps"),
    ),
  ).toMatchObject({
    surface: "host",
    test: true,
  })
})

test("POST /errors/test-log wants what /errors does", () => {
  const none = new URLSearchParams()
  expect(needOf("POST", "/errors/test-log", none)).toBe("admin")
  expect(needOf("POST", "/errors", none)).toBe("admin")
})

test("a warning about a failure counted where it happened isn't an error of its own", async () => {
  const sent = sink()
  await Effect.runPromise(
    Effect.andThen(
      Effect.logWarning(`Couldn't judge: No login is linked in ${COUNTED}`),
      Effect.logWarning("Couldn't judge: something else"),
    ).pipe(Effect.provide(logged("core"))),
  )
  await flushErrors()
  expect(sent.map((r) => r.message)).toEqual(["Couldn't judge: something else"])
})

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
