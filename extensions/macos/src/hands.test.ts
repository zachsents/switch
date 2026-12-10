// What the hands helper says went wrong: a refusal of what the caller asked is the kit's checked
// Rejected (answered, never the extension failing); anything else stays a fault.
import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { Rejected } from "switch-ext-kit"

import { failure } from "./hands.ts"
import { source } from "./hands-source.ts"

test("the screen locked behind the password is a refusal, answered but not a fault", () => {
  const e = failure("ui", 1, {
    error:
      "step 1 (keys) failed: The screen is locked behind the user's password. Done before it: 0",
    refused: true,
  })
  expect(e).toBeInstanceOf(Rejected)
  expect((e as Rejected).check).toBe(true)
  expect((e as Rejected).reason).toContain("The screen is locked")
})

test("a fault (no Accessibility permission, a helper that died) stays an error", () => {
  const e = failure("ui", 1, { error: "No Accessibility permission" })
  expect(e).not.toBeInstanceOf(Rejected)
  expect(e.message).toBe("No Accessibility permission")
  expect(failure("ui", 9, null).message).toBe("hands ui exited 9")
})

test("a refusal thrown in a tool's task reaches the kit still a checked Rejected", async () => {
  const exit = await Effect.runPromiseExit(
    Effect.tryPromise({
      try: () => Promise.reject(failure("ui", 1, { error: "no ui op x", refused: true })),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    }),
  )
  expect(Exit.isFailure(exit)).toBe(true)
  const err = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined
  const thrown = err !== undefined && "error" in err ? err.error : undefined
  expect(thrown).toBeInstanceOf(Rejected)
})

test("the helper marks the locked screen and a step's refusal as refused, and faults not", () => {
  expect(source).toContain(`throw refuse("The screen is locked behind the user's password")`)
  expect(source).toContain(`throw fail("No Accessibility permission")`)
  expect(source).toContain("refused: e.refused")
})

test("unlocking declares the person active, so the lock screen checks the password at once", () => {
  // The lock screen holds a password's check for an idle person's return and fails it unchecked
  // five seconds on; posted keystrokes aren't activity.
  expect(source).toContain("IOPMAssertionDeclareUserActivity")
  const unlock = source.slice(source.indexOf("A secret typed on a screen locked"))
  expect(unlock.indexOf("declareActive()")).toBeLessThan(unlock.indexOf("typeText(value)"))
  expect(unlock.lastIndexOf("declareActive()", unlock.indexOf("post(36)"))).toBeGreaterThan(
    unlock.indexOf("typeText(value)"),
  )
})
