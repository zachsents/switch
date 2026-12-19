// What the hands helper says went wrong: a refusal of what the caller asked is the kit's checked
// Rejected (answered, never the extension failing); anything else stays a fault.
import { expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import { Rejected } from "switch-ext-kit"

import { failure, keepConcealed, withConcealed } from "./hands.ts"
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
      try: async () => Promise.reject(failure("ui", 1, { error: "no ui op x", refused: true })),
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

test("a field's value is concealed when it's secure, named as a code or password, or a secret went in", () => {
  const conceal = source.slice(source.indexOf("func concealed("))
  expect(conceal).toContain('subrole == "AXSecureTextField"')
  expect(conceal).toContain("concealedFields.contains(signature(e))")
  expect(conceal).toContain("concealedWords.firstMatch")
  // Every value shown goes through it: describe, find's match, the focused field.
  expect(source).toContain('return concealed(e) ? "[concealed]" : v')
  expect(source).toContain('if concealed(e) {\n    out["concealed"] = true')
  // set and type with a secret remember where it went.
  const set = source.slice(source.indexOf('case "set" where s["secret"]'))
  expect(set.indexOf("remember(e)")).toBeLessThan(set.indexOf('case "set":'))
  const type = source.slice(source.indexOf('case "type" where s["secret"]'))
  expect(type.indexOf("remember(raw as! AXUIElement)")).toBeLessThan(type.indexOf('case "type":'))
})

test("the fields a secret went into are kept and given to every read after", () => {
  expect(withConcealed("ui", { op: "find" })).toEqual({ op: "find" })
  keepConcealed('noise\n{"conceal":["123\\u001fAXTextField\\u001f\\u001f\\u001fSecurity code"]}\n')
  keepConcealed('{"conceal": broken')
  expect(withConcealed("ui", { op: "find" })).toEqual({
    op: "find",
    conceal: ["123\u001FAXTextField\u001F\u001F\u001FSecurity code"],
  })
  expect(withConcealed("focused", { pid: 1 })).toHaveProperty("conceal")
  expect(withConcealed("glance", {})).toEqual({})
})
