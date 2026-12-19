// The tab widget doesn't ask for the held tab's picture every 2 s whether one is held or not (Dec 18,
// 75 "Nothing held" errors in three minutes): the extension says when a tab is held or released
// (browser.held), the widget calls and shows nothing until one is, and what it's told is read here.
import { afterEach, expect, test } from "bun:test"

import { newestHeld, noteHeld, onHeld } from "../src/session.ts"
import { tabHtml } from "../src/view/build.ts"
import { heldSession, NOTHING, retryMs } from "../src/view/held.ts"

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

test("the host's tool result is the held tab, or none", () => {
  expect(heldSession({ structuredContent: { session: "work" } })).toBe("work")
  expect(heldSession({ structuredContent: { session: null } })).toBe("")
  expect(heldSession({ content: [] })).toBe("")
  expect(heldSession(null)).toBe("")
})

test("a failing picture is asked for less and less often, never faster than idle", () => {
  expect(retryMs(1, 2000)).toBe(4000)
  expect(retryMs(3, 2000)).toBe(16_000)
  expect(retryMs(10, 2000)).toBe(30_000)
})

test("the widget builds with no poll when nothing is held", () => {
  const html = tabHtml("browser")
  expect(html).toContain("<script>")
  expect(NOTHING).toContain("Nothing is held")
})
