// A wake that said nothing leaves its last words in the session as if they were a reply. Dec 1,
// a shop space: "why so long ?" after the rods' 150 mm was answered about a wake's unsent "the print takes
// about 40 minutes".
import { expect, test } from "bun:test"

import { TurnId } from "@switch/brain"

import type { Item } from "./events.ts"
import { build, exchangeText, UNSAID } from "./transcript.ts"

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
  const texts = build(rows, { full: 1, budget: 100_000 }).flatMap((m) =>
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
