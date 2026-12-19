// The tab widget asks for the held tab every couple of seconds; with none held (Dec 18, 25 in a minute)
// that is a refusal it shows as words, never an error filed against the extension.
import { expect, test } from "bun:test"
import { Rejected } from "switch-ext-kit"

import { noteHeld } from "../src/session.ts"

// app.ts reads the machine name as it loads: the same one chrome-errors.test.ts expects.
process.env.SWITCH_MACHINE = "mac-a"
const { shown } = await import("../src/app.ts")

test("view with nothing held is a refusal that says what shows here", () => {
  try {
    shown(undefined)
    throw new Error("shown answered")
  } catch (error) {
    expect(error).toBeInstanceOf(Rejected)
    if (error instanceof Rejected) {
      expect(error.check).toBe(true)
      expect(error.reason).toContain("Nothing is held")
    }
  }
})

test("a named session, or a held one, is shown", () => {
  expect(shown("work")).toBe("work")
  noteHeld("waiting", Date.now() + 60_000)
  expect(shown(undefined)).toBe("waiting")
  noteHeld("waiting", 0)
})
