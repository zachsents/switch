// An error's surprise closes once what failed works again, not only after a day without it.
import { expect, test } from "bun:test"

import { WORKING_MS, working } from "./errors-watch.ts"
import type { Health } from "./errors-watch.ts"

const at = 1_000_000_000
const later = at + WORKING_MS
const health = (linked: string[], scripts: Health["scripts"] = new Map()): Health => ({
  linked: new Set(linked),
  scripts,
})

test("an extension that crashed closes once it's linked again and quiet", () => {
  const clock = { surface: "extension:clock", machine: "server-a", last_at: at }
  expect(working(clock, health(["clock"]), later)).toBe(true)
  expect(working(clock, health(["clock"]), later - 1)).toBe(false)
  expect(working(clock, health(["calendar"]), later)).toBe(false)
  const ghostty = { surface: "extension:ghostty", machine: "mac-a", last_at: at }
  expect(working(ghostty, health(["ghostty-mac-a"]), later)).toBe(true)
  expect(working(ghostty, health(["ghostty-mac-b"]), later)).toBe(false)
  const chrome = { surface: "extension:browser/extension", machine: "mac-a", last_at: at }
  expect(working(chrome, health(["browser"]), later)).toBe(true)
})

test("a script that failed closes once it's retired or set again", () => {
  const probe = { surface: "script:errpath-test-script", machine: "server-a", last_at: at }
  expect(
    working(
      probe,
      health([], new Map([["errpath-test-script", { retired: true, setAt: 0 }]])),
      later,
    ),
  ).toBe(true)
  expect(
    working(
      probe,
      health([], new Map([["errpath-test-script", { retired: false, setAt: at + 5 }]])),
      later,
    ),
  ).toBe(true)
  expect(
    working(
      probe,
      health([], new Map([["errpath-test-script", { retired: false, setAt: at - 5 }]])),
      later,
    ),
  ).toBe(false)
  expect(working(probe, health([]), later)).toBe(false)
})

test("a host that failed closes once its machine links again; the core's own errors wait the day", () => {
  const host = { surface: "host", machine: "mac-b", last_at: at }
  expect(working(host, health(["desktop-mac-b"]), later)).toBe(true)
  expect(working(host, health(["desktop-mac-a"]), later)).toBe(false)
  expect(
    working({ surface: "core", machine: "server-a", last_at: at }, health(["clock"]), later),
  ).toBe(false)
})
