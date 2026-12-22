// The tab widget doesn't ask for the held tab's picture every 2 s whether one is held or not (Dec 18,
// 75 "Nothing held" errors in three minutes): the extension says when a tab is held or released
// (browser.held), and the widget calls and shows nothing until one is.
import { afterEach, expect, test } from "bun:test"

import { newestHeld, noteHeld, onHeld } from "../src/session.ts"

// app.ts reads the machine name as it loads: the same one chrome-errors.test.ts expects.
process.env.SWITCH_MACHINE = "mac-a"
const { browserApp } = await import("../src/app.ts")

const heard: (string | null)[] = []
onHeld((session) => {
  heard.push(session)
})

afterEach(() => {
  noteHeld("a", 0)
  noteHeld("b", 0)
  heard.length = 0
})

test("a hold and a release are each said once, with what's held then", () => {
  noteHeld("a", Date.now() + 60_000)
  noteHeld("a", Date.now() + 120_000)
  expect(heard).toEqual(["a"])
  noteHeld("b", Date.now() + 60_000)
  noteHeld("b", 0)
  expect(heard).toEqual(["a", "b", "a"])
  noteHeld("a", 0)
  expect(heard).toEqual(["a", "b", "a", null])
  expect(newestHeld()).toBeNull()
})

test("a hold running out is said at its end, with no one asking", async () => {
  noteHeld("a", Date.now() + 40)
  expect(heard).toEqual(["a"])
  await Bun.sleep(120)
  expect(heard).toEqual(["a", null])
})

test("the widget asks for a picture only while a tab is held, and says when none is", () => {
  const tab = browserApp.widgets?.find((w) => w.name === "tab")
  expect(tab?.tool).toBe("held")
  expect(tab?.jot).toContain("feed when:@session tool:view args:session ")
  expect(tab?.jot).toMatch(/text "Nothing is held[^"]*" unless:@session /u)
})
