// The supervisor's pace findings (serial: a list walked alone; batching: results held) fire on a
// task that works alone, not on one waiting on a watch of its own, collecting its subagents' work,
// or raised for its pace a moment ago. Dec 8: task-6cc36540e343 fanned ten subagents out, merged
// their work, then waited on its deploy, and was raised as batching at 14:31 and serial at 14:33.
import { expect, test } from "bun:test"
import { HOME, ThreadId } from "@switch/brain"

import { findingsOf } from "./supervise.ts"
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
  worked: [],
  files: [],
  startedAt: now - 30 * MIN,
  runAt: now - 30 * MIN,
  turnAt: now - 30 * MIN,
  unbegun: false,
  lastAt: now - 10_000,
  lastWhat: "Bash",
  movedAt: null,
  pending: null,
  outcomeAt: now - MIN,
  outcomes: 6,
  fannedAt: null,
  subagents: [],
  outcomeTimes: [25, 20, 15, 10, 5, 1].map((m) => now - m * MIN),
  waits: [],
  busy: [],
  fanned: [],
  changedAt: null,
  pacedAt: null,
  serialSeen: false,
  batchings: 0,
  ...over,
})

const findings = (t: Watched, shows = 1) =>
  findingsOf(
    { running: [t], queued: [], polls: [], pairs: [], open: [], over: [], gone: [] },
    now,
    new Map(),
    new Map([[t.thread, shows]]),
  )

const kinds = (t: Watched) => findings(t).map((f) => f.id.split(":")[1])

test("waiting on its own watch is no walking, and no holding of results", () => {
  const waiting = task({ waits: [[now - 12 * MIN, now]], outcomeAt: now - 13 * MIN })
  expect(kinds(waiting)).toEqual([])
  const holding = task({ outcomeAt: now - 13 * MIN, changedAt: now - 12 * MIN })
  expect(kinds(holding)).toContain("batching")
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

test("results are held only once there are some: from the first change, not while reading", () => {
  const quiet = { outcomeAt: null, outcomeTimes: [], runAt: now - 15 * MIN }
  expect(kinds(task(quiet))).toEqual([])
  expect(kinds(task({ ...quiet, changedAt: now - 11 * MIN }))).toEqual(["batching"])
  // Nothing in a file (a list walked in a browser), for twice as long.
  expect(kinds(task({ ...quiet, runAt: now - 21 * MIN }))).toEqual(["batching"])
})

test("a long call, a job on a box and subagents at work aren't holding results", () => {
  const held = { outcomeAt: null, outcomeTimes: [], changedAt: now - 14 * MIN }
  expect(kinds(task(held))).toEqual(["batching"])
  expect(kinds(task({ ...held, busy: [[now - 9 * MIN, now]] }))).toEqual([])
  expect(kinds(task({ ...held, fanned: [[now - 12 * MIN, now]] }))).toEqual([])
})

test("a pace its space has seen isn't raised again as serial, nor as batching until twice as long", () => {
  const seen = { pacedAt: now - 20 * MIN }
  expect(kinds(task({ ...seen, serialSeen: true }))).toEqual([])
  const held = { ...seen, outcomeTimes: [], batchings: 1 }
  expect(kinds(task({ ...held, changedAt: now - 12 * MIN }))).toEqual([])
  expect(kinds(task({ ...held, changedAt: now - 21 * MIN }))).toEqual(["batching"])
})

test("Dec 24: five parts of one build, not five results the user waits on", () => {
  // Active ms since the start or last commit, and since the first edit after it, at each raise.
  const windows = [
    [897_047, 636_116],
    [764_795, 626_988],
    [921_606, 660_822],
    [641_396, 601_352],
    [639_900, 605_506],
  ] as const
  for (const [quiet, held] of windows) {
    const part = task({
      parent: ThreadId.make("task-build"),
      runAt: now - quiet,
      outcomeAt: null,
      outcomeTimes: [],
      changedAt: now - held,
    })
    expect(findings(part)).toEqual([])
    const direct = findings({ ...part, parent: ThreadId.make("space:home") })
    expect(direct.map((f) => [f.id.split(":")[1], f.wake])).toEqual([["batching", "space:home"]])
  }
})

test("a long hold or a stall wakes the parent, but the surprise tracks the child", () => {
  const parent = ThreadId.make("task-build")
  const part = task({ parent, outcomeAt: null, outcomeTimes: [], changedAt: now - 20 * MIN })
  const held = findings(part)
  const stalled = findings({ ...part, lastAt: now - 10 * MIN }, 0)
  expect([...held, ...stalled].map((f) => [f.id.split(":")[1], f.wake, f.task])).toEqual([
    ["batching", parent, part.thread],
    ["stalled", parent, part.thread],
  ])
  expect(held[0]?.text).not.toContain("the user waits")
  expect(findings({ ...part, busy: [[now - 2 * MIN, now]] })).toEqual([])
})
