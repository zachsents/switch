// The supervisor replayed over the tasks it flagged on Dec 8, saved from the brain by
// scripts/supervise-fixture.ts: the wrong flags stay gone, the right ones keep firing. Seconds,
// where a replay of the whole brain (scripts/supervise-replay.ts) takes minutes.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"

import { fixtureBrain, isFixture, replay } from "./supervise-replay.ts"

const MIN = 60_000
/** Dec 8, 2026, Pacific time, as the brain's clock read it. */
const at = (h: number, m: number) => 1_796_716_800_000 + (h * 60 + m) * MIN

const fixture: unknown = JSON.parse(
  gunzipSync(readFileSync(new URL("fixtures/supervise-dec8.json.gz", import.meta.url))).toString(),
)
if (!isFixture(fixture)) {
  throw new Error("fixtures/supervise-dec8.json.gz isn't a fixture")
}
const raised = replay(fixtureBrain(fixture), at(12, 30), at(20, 10))
const of = (task: string, kind: string) =>
  raised.filter((r) => r.task === task && r.id.startsWith(`task:${kind}:`))

test("Dec 8 fixture: the queue cleanup walking its cards alone is serial at 13:06", () => {
  expect(of("task-c4d88964985c", "serial").map((r) => r.at)).toContain(at(13, 6))
})

test("Dec 8 fixture: a task resumed on one new item at 19:49 isn't serial or batching", () => {
  const late = [...of("task-57c969c605ee", "serial"), ...of("task-57c969c605ee", "batching")]
  expect(late.filter((r) => r.at >= at(19, 49))).toEqual([])
})

test("Dec 8 fixture: a task waiting on its deploy, its subagents' work merged, isn't serial or batching", () => {
  const paced = [...of("task-6cc36540e343", "serial"), ...of("task-6cc36540e343", "batching")]
  expect(paced.filter((r) => r.at >= at(14, 7) && r.at <= at(14, 40))).toEqual([])
})

test("Dec 8 fixture: each dead loop is raised once, as it ran, never again", () => {
  for (const task of [
    "task-d965c85b5146",
    "task-53c01eeb36ec",
    "task-379abf6f5847",
    "task-f6880d4d8d8c",
    "task-a8da4083fc1a",
    "task-fa481669d914",
  ]) {
    const polls = of(task, "poll")
    expect([task, new Set(polls.map((r) => r.id)).size]).toEqual([task, polls.length])
    expect([task, polls.filter((r) => r.at >= at(15, 0))]).toEqual([task, []])
  }
})

test("Dec 8 fixture: a background loop the guard refused isn't raised", () => {
  expect(of("task-c3aa2d3c111c", "poll")).toEqual([])
})
