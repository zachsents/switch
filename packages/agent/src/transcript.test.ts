// A wake that said nothing leaves its last words in the session as if they were a reply. Dec 1,
// a shop space: "why so long ?" after the rods' 150 mm was answered about a wake's unsent "the print takes
// about 40 minutes".
import { expect, test } from "bun:test"

import { TurnId } from "@switch/brain"

import type { Item } from "./events.ts"
import { build, exchangeText, paysToRebuild, recent, UNSAID } from "./transcript.ts"

const rods = TurnId.make("eac93531")
const wake = TurnId.make("a8156b49")
const rows: Item[] = [
  {
    turn: rods,
    kind: "user",
    text: "how long do the rods need to be for the new winder",
    delta: "",
  },
  {
    turn: rods,
    kind: "tool",
    id: "t1",
    name: "mcp__apps__call_tool",
    input: { name: "autonomy_say", arguments: { text: "150 mm each" } },
  },
  { turn: rods, kind: "result", id: "t1", output: '{"said":true}', error: false },
  { turn: rods, kind: "text", text: "150 mm each, one per stand." },
  { turn: wake, kind: "user", text: "", delta: "<brain-delta>\nBravo printing\n</brain-delta>" },
  {
    turn: wake,
    kind: "tool",
    id: "t2",
    name: "mcp__apps__call_tool",
    input: { name: "autonomy_nothing", arguments: {} },
  },
  { turn: wake, kind: "result", id: "t2", output: '{"nothing":true}', error: false },
  {
    turn: wake,
    kind: "text",
    text: "Bambu's scraper grip is printing on Bravo now. About 40 minutes.",
  },
]

test("a turn that said nothing has its words marked as never shown; a said one's stay", () => {
  const texts = build({ rows, more: false }, { full: 1 }).flatMap((m) =>
    m.role === "assistant" ? m.content.filter((b) => b.type === "text").map((b) => b.text) : [],
  )
  expect(texts).toEqual([
    "150 mm each, one per stand.",
    `${UNSAID}Bambu's scraper grip is printing on Bravo now. About 40 minutes.`,
  ])
  expect(
    exchangeText(
      rows.filter((r) => r.turn === wake),
      false,
    ),
  ).toContain("Switch (private, never posted): Bambu's")
  expect(
    exchangeText(
      rows.filter((r) => r.turn === rods),
      false,
    ),
  ).toContain("Switch: 150 mm each, one per stand.")
})

/** A record of `n` turns, each a question, a call with a big result, and an answer. */
const record = (n: number) =>
  Array.from({ length: n }, (_, i): Item[] => {
    const turn = TurnId.make(`t${String(i)}`)
    return [
      { turn, kind: "user", text: `question ${String(i)}`, delta: "" },
      { turn, kind: "tool", id: `c${String(i)}`, name: "Read", input: {} },
      { turn, kind: "result", id: `c${String(i)}`, output: "x".repeat(900), error: false },
      { turn, kind: "text", text: `answer ${String(i)}` },
    ]
  })
    .flat()
    .map((r, i) => ({ ...r, seq: i + 1 }))

/** `rows` a page at a time, newest first, and how many were read. */
const paged = (all: readonly (Item & { readonly seq: number })[]) => {
  const asked = { rows: 0 }
  const page = (before: number, limit: number) => {
    const got = all
      .filter((r) => r.seq < before)
      .toReversed()
      .slice(0, limit)
    asked.rows += got.length
    return got
  }
  return { asked, page }
}

test("a rebuild reads only the end of a long record, whole turns that fit", () => {
  const all = record(5000)
  const { asked, page } = paged(all)
  // 1,000 tokens: the last turn whole (about 930 characters), then questions and answers alone.
  const kept = recent(page, { full: 1, budget: 1000 })
  expect(asked.rows).toBeLessThan(1000)
  expect(kept.more).toBe(true)
  expect(kept.rows[0]?.kind).toBe("user")
  expect(kept.rows).toEqual(all.slice(-kept.rows.length))
  const texts = build(kept, { full: 1 }).flatMap((m) => m.content.map((b) => b.text ?? b.type))
  expect(texts[0]).toStartWith("(Earlier exchanges are in the brain")
  expect(texts.filter((t) => t === "tool_use")).toHaveLength(1)
  expect(texts.at(-1)).toEndWith("answer 4999")
})

test("a short record is read whole, and one turn over the budget is still kept", () => {
  const short = record(3)
  expect(recent(paged(short).page, { full: 3, budget: 80_000 })).toMatchObject({
    rows: short,
    more: false,
  })
  expect(recent(paged(short).page, { full: 3, budget: 1 }).rows).toEqual(short.slice(-4))
  expect(recent(paged([]).page, { full: 3, budget: 1 })).toEqual({
    rows: [],
    more: false,
    chars: 0,
  })
})

test("a result that came after the next turn began stays with its own turn", () => {
  const [ask, call, result, answer, ...next] = record(2)
  if (!ask || !call || !result || !answer) {
    throw new Error("no record")
  }
  const late = [ask, call, answer, ...next, result].map((r, i) => ({ ...r, seq: i + 1 }))
  expect(recent(paged(late).page, { full: 3, budget: 80_000 }).rows).toEqual(late)
  // Its turn isn't kept: neither is the result.
  const kept = recent(paged(late).page, { full: 3, budget: 1 }).rows
  expect(new Set(kept.map((r) => r.turn))).toEqual(new Set([TurnId.make("t1")]))
})

/** The characters a rebuild of `items` keeps. */
const chars = (items: readonly Item[]) =>
  recent(paged(items.map((r, i) => ({ ...r, seq: i + 1 }))).page, { full: 3, budget: 80_000 }).chars

// Dec 21: a deploy paused turns of 250k tokens and more, each session was rebuilt right after, and a
// turn long enough came back whole: written to the cache again for nothing.
test("a session one long turn fills isn't rebuilt while its cache is warm; one of many turns is", () => {
  const context = 300_000
  const turn = TurnId.make("long")
  const long = Array.from({ length: 700 }, (_, i): Item[] => [
    { turn, kind: "tool", id: `l${String(i)}`, name: "Read", input: {} },
    { turn, kind: "result", id: `l${String(i)}`, output: "x".repeat(1000), error: false },
  ]).flat()
  const one: Item[] = [{ turn, kind: "user", text: "build it", delta: "" }, ...long]
  expect(paysToRebuild(chars(one), context)).toBe(false)
  expect(paysToRebuild(chars(record(800)), context)).toBe(true)
})
