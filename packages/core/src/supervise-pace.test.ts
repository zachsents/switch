// The supervisor's pace findings (serial: a list walked alone; batching: results held) fire on a
// task that works alone, not on one waiting on a watch of its own, collecting its subagents' work,
// or raised for its pace a moment ago. Dec 8: task-6cc36540e343 fanned ten subagents out, merged
// their work, then waited on its deploy, and was raised as batching at 14:31 and serial at 14:33.
import { expect, test } from "bun:test"
import { HOME, ThreadId } from "@switch/brain"

import { findingsOf, working } from "./supervise.ts"
import type { Watched } from "./supervise.ts"

const MIN = 60_000
const now = 1000 * MIN

const task = (over: Partial<Watched>): Watched => ({
  thread: ThreadId.make("task-x"),
  parent: null,
  title: "Walk the list",
  space: HOME,
  host: "mini",
  brief: "",
  said: "",
  items: [],
  files: [],
  startedAt: now - 30 * MIN,
  runAt: now - 30 * MIN,
  turnAt: now - 30 * MIN,
  unbegun: false,
  lastAt: now - 10_000,
  lastWhat: "Bash",
  pending: null,
  outcomeAt: now - MIN,
  outcomes: 6,
  fannedAt: null,
  subagents: [],
  outcomeTimes: [25, 20, 15, 10, 5, 1].map((m) => now - m * MIN),
  waits: [],
  pacedAt: null,
  ...over,
})

const kinds = (t: Watched) =>
  findingsOf(
    { running: [t], queued: [], polls: [], pairs: [], open: [], over: [], gone: [] },
    now,
    new Map(),
    new Map([[t.thread, 1]]),
  ).map((f) => f.id.split(":")[1])

test("a list walked alone is serial", () => {
  expect(kinds(task({}))).toEqual(["serial"])
})

test("waiting on its own watch is no walking, and no holding of results", () => {
  const waiting = task({ waits: [[now - 12 * MIN, now]], outcomeAt: now - 13 * MIN })
  expect(kinds(waiting)).toEqual([])
  expect(kinds(task({ outcomeAt: now - 13 * MIN }))).toContain("batching")
})

test("results its subagents' work lands as aren't its walking", () => {
  const fanned = task({
    fannedAt: now - 26 * MIN,
    subagents: Array.from({ length: 10 }, (_, i) => now - 27 * MIN + i * 6000),
  })
  expect(kinds(fanned)).toEqual([])
  const fewer = task({ fannedAt: now - 26 * MIN, subagents: [now - 26 * MIN, now - 26 * MIN] })
  expect(kinds(fewer)).toEqual(["serial"])
})

test("a task raised for its pace lately isn't raised again", () => {
  expect(kinds(task({ pacedAt: now - 2 * MIN }))).toEqual([])
  expect(kinds(task({ pacedAt: now - 20 * MIN }))).toEqual(["serial"])
})

test("working leaves out the time waiting on watches", () => {
  expect(
    working(now - 30 * MIN, now, [
      [now - 20 * MIN, now - 10 * MIN],
      [now - 15 * MIN, now - 5 * MIN],
    ]),
  ).toBe(15 * MIN)
})
