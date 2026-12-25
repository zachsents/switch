// Which pairs of tasks can be the same work: two that both act on one item or change one file, not
// two that heard of one. Each case is as the log has it (times, ids, calls), its words left out, and
// replayed with the decision model saying yes to every pair.
import { expect, test } from "bun:test"

import { fixtureBrain, replay } from "./supervise-replay.ts"
import { factsOf, findingsOf, pairKey } from "./supervise.ts"

const MIN = 60_000
/** A time in December 2026, Pacific. */
const at = (d: number, h: number, m: number) => Date.UTC(2026, 11, d, h + 8, m)

interface Step {
  readonly task: string
  readonly at: number
  readonly turn?: string
  readonly call?: string
  readonly args?: Readonly<Record<string, unknown>>
  readonly output?: string
  /** A file it edits. */
  readonly file?: string
}

/** A brain where each step is a call and its answer, or (with neither call nor file) a turn's words. */
const brain = (
  parents: Readonly<Record<string, string>>,
  steps: readonly Step[],
  items: readonly (readonly [string, number, number | null])[] = [],
) => {
  const rows = steps
    .toSorted((a, b) => a.at - b.at)
    .flatMap((s, i) => {
      const id = `call-${i}`
      const row = (body: unknown) => ({ ...s, body: JSON.stringify(body) })
      if (s.file !== undefined) {
        return [row({ kind: "tool", id, name: "Edit", input: { file_path: s.file } })]
      }
      return s.call === undefined
        ? [row({ kind: "user", text: "" })]
        : [
            row({
              kind: "tool",
              id,
              name: "mcp__apps__call_tool",
              input: { name: s.call, arguments: s.args },
            }),
            row({ kind: "result", id, output: s.output ?? "{}" }),
          ]
    })
    .map((r, i) => ({ ...r, seq: i + 1 }))
  return fixtureBrain({
    threads: Object.entries(parents).map(([thread, parent]) => ({
      thread,
      parent,
      title: thread,
      cwd: "",
      model: "",
      permissions: "{}",
      host: "mini:a",
      status: "running",
    })),
    events: rows.map((r) => ({
      seq: r.seq,
      id: `e-${r.seq}`,
      time: r.at,
      type: "turn.item",
      v: 1,
      source: "fixture",
      payload: "{}",
    })),
    thread_items: rows.map((r) => ({
      seq: r.seq,
      thread: r.task,
      turn: r.turn ?? r.task,
      body: r.body,
    })),
    action_items: items.map(([id, opened, closed]) => ({
      id,
      space: "home",
      status: closed === null ? "open" : "done",
      decision: "",
      opened_at: opened,
      closed_at: closed,
      data: "{}",
    })),
  })
}

const overlapsIn = (db: ReturnType<typeof brain>, from: number, to: number) =>
  replay(db, from, to, [], true)
    .filter((r) => r.id.startsWith("task:overlap:"))
    .map((r) => r.id)

const revise = (id: string) => ({
  call: "autonomy_action_item",
  args: { id },
  output: `{"revised":true,"id":"${id}"}`,
})
const close = (id: string) => ({
  call: "autonomy_close_item",
  args: { id },
  output: `{"closed":"${id}"}`,
})
const read = (id: string) => ({
  call: "brain_query",
  args: { from: "items", where: [{ field: "id", op: "==", value: id }] },
  output: `{"rows":[{"id":"${id}"}]}`,
})

test("Dec 25: parts of one build that looked up their parent's closed card aren't the same work", () => {
  const card = "i-e4b42444ed"
  const [people, outside, platform] = [
    "task-21d195013045",
    "task-f0c403884e17",
    "task-13f95b97dc35",
  ] as const
  const build = "task-14d268c7c1cd"
  const db = brain(
    { [people]: build, [outside]: build, [platform]: build },
    [
      ...[people, outside, platform].flatMap((task) => [
        { task, at: at(25, 3, 0) },
        { task, at: at(25, 13, 36), call: "Read" },
      ]),
      { task: outside, at: at(25, 9, 11), ...read(card) },
      { task: platform, at: at(25, 9, 17), ...read(card) },
      {
        task: platform,
        at: at(25, 9, 18),
        call: "task_steer",
        args: { taskId: build, text: `Your question ${card} shows as dismissed` },
      },
      { task: people, at: at(25, 9, 41), ...read(card) },
    ],
    [[card, at(25, 9, 6), at(25, 9, 7)]],
  )
  expect(overlapsIn(db, at(25, 9, 5), at(25, 13, 36))).toEqual([])
})

test("Dec 8: two tasks that both reworked the iMessage sign-in card are the same work", () => {
  const card = "i-551202e78a"
  const [messages, recovery] = ["task-23d5f6a3e815", "task-e50b96e0fd6a"] as const
  const db = brain(
    { [messages]: "space:home", [recovery]: "space:switchboard" },
    [
      { task: messages, turn: "m1", at: at(6, 17, 14) },
      { task: messages, turn: "m1", at: at(6, 17, 21), ...revise(card) },
      { task: recovery, turn: "r1", at: at(7, 15, 35) },
      {
        task: recovery,
        turn: "r1",
        at: at(7, 15, 57),
        call: "autonomy_action_item",
        args: { id: card, revising: true },
        output: `{"revising":true,"id":"${card}"}`,
      },
      { task: recovery, turn: "r2", at: at(8, 12, 51) },
      { task: recovery, turn: "r2", at: at(8, 13, 28), call: "Read" },
      { task: messages, turn: "m2", at: at(8, 12, 57) },
      { task: messages, turn: "m2", at: at(8, 13, 6), call: "Read" },
    ],
    // Closed as the two came to run together: both had worked on it all the same.
    [[card, at(5, 0, 38), at(8, 12, 56)]],
  )
  expect(overlapsIn(db, at(8, 12, 50), at(8, 13, 30))).toEqual([
    `task:overlap:${messages}|${recovery}`,
  ])
})

test("an act the app refused, or a close after another's, is no work on an item", () => {
  const start = 1000 * MIN
  const card = "i-0123456789"
  const pairs = (second: Omit<Step, "task" | "at">, closed: number | null) =>
    factsOf(
      brain(
        { "task-a": "space:home", "task-b": "space:home" },
        [
          { task: "task-a", at: start },
          { task: "task-b", at: start },
          {
            task: "task-a",
            at: start + MIN,
            call: "autonomy_action_item",
            args: {},
            output: `{"opened":true,"id":"${card}"}`,
          },
          { task: "task-b", at: start + 5 * MIN, ...second },
        ],
        [[card, start + MIN, closed]],
      ),
      start + 6 * MIN,
    ).pairs.length
  expect(pairs(revise(card), null)).toBe(1)
  expect(pairs({ ...revise(card), output: `${card} is done already` }, start + 3 * MIN)).toBe(0)
  expect(pairs(close(card), start + 5 * MIN)).toBe(1)
  expect(pairs(close(card), start + 3 * MIN)).toBe(0)
})

test("two parts of one task that overlap wake that task; others wake the newer's space", () => {
  const start = 1000 * MIN
  const wakes = (a: string, b: string) => {
    const file = "packages/core/src/server.ts"
    const db = brain({ "task-a": a, "task-b": b }, [
      { task: "task-a", at: start },
      { task: "task-b", at: start + MIN },
      { task: "task-a", at: start + 2 * MIN, file },
      { task: "task-b", at: start + 2 * MIN, file },
    ])
    const now = start + 3 * MIN
    const same = new Map([[pairKey("task-a", "task-b"), 1]])
    return findingsOf(factsOf(db, now), now, same, new Map()).map((f) => [
      String(f.task),
      String(f.wake),
    ])
  }
  expect(wakes("task-build", "task-build")).toEqual([["task-b", "task-build"]])
  expect(wakes("task-build", "task-other")).toEqual([["task-b", "space:home"]])
  expect(wakes("space:home", "space:home")).toEqual([["task-b", "space:home"]])
})

test("a pair raised and settled isn't raised again as the two stop and resume", () => {
  const start = 1000 * MIN
  const file = "packages/core/src/server.ts"
  const db = brain({ "task-a": "space:home", "task-b": "space:home" }, [
    { task: "task-a", at: start },
    { task: "task-a", at: start + 60 * MIN, file },
    { task: "task-b", turn: "b1", at: start, file },
    { task: "task-a", at: start + MIN, file },
    { task: "task-b", turn: "b1", at: start + 10 * MIN, call: "Read" },
    { task: "task-b", turn: "b2", at: start + 30 * MIN },
    { task: "task-b", turn: "b2", at: start + 40 * MIN, call: "Read" },
  ])
  expect(overlapsIn(db, start, start + 60 * MIN)).toEqual(["task:overlap:task-a|task-b"])
})
