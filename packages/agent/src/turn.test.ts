// Dec 1, 20:32: a turn's say was sent back by the reply check four times; the say counted as its
// choice, so it ended on plain text and the user heard nothing. A turn that ends on a refused say
// goes back to say it.
import { expect, test } from "bun:test"

import { ThreadId } from "@switch/brain"

import type { CliMessage } from "./claude.ts"
import type { Thread } from "./events.ts"
import { UNSENT } from "./promised.ts"
import { absorb, newTurn, owe, steerPriority, TOOL_HOLDS_STEER_MS } from "./turn.ts"

const thread: Thread = {
  thread: ThreadId.make("space:shop"),
  parent: null,
  title: "shop",
  cwd: "/",
  model: "m",
  permissions: { tools: [], mode: "dontAsk", delegate: false },
  host: null,
  session: null,
  status: "idle",
  turn: null,
  result: "",
  resetAt: null,
  context: 0,
  costUsd: 0,
  seen: 0,
  endedAt: 0,
}

const say = (id: string, text: string): CliMessage => ({
  type: "assistant",
  message: {
    content: [
      {
        type: "tool_use",
        id,
        name: "mcp__apps__call_tool",
        input: { name: "autonomy_say", arguments: { text } },
      },
    ],
  },
})

const answered = (id: string, error: boolean): CliMessage => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, content: "x", is_error: error }] },
})

const ended = (text: string): CliMessage => ({ type: "result", result: text, is_error: false })

const started = (uuid: string): CliMessage => ({
  type: "command_lifecycle",
  command_uuid: uuid,
  state: "started",
})

const turn = () => {
  const t = newTurn(thread)
  t.pending.set("u", "queued")
  owe(t, "u")
  absorb(t, [started("u")])
  return t
}

test("a turn ending on a refused say goes back to say it, till one goes", () => {
  const t = turn()
  absorb(t, [say("a", "It's 2 mm."), answered("a", true)])
  expect(absorb(t, [ended("It's 2 mm.")]).nudge).toBe(UNSENT)
  absorb(t, [say("b", "It's 2 mm, per the chart."), answered("b", true)])
  expect(absorb(t, [ended("")]).nudge).toBe(UNSENT)
  absorb(t, [say("c", "It's 2 mm, per the chart."), answered("c", false)])
  const end = absorb(t, [ended("")])
  expect(end.nudge).toBeNull()
  expect(end.end?.result).toBe("It's 2 mm.")
})

test("a say that went isn't asked again", () => {
  const t = turn()
  absorb(t, [say("a", "Done."), answered("a", false)])
  expect(absorb(t, [ended("Done.")]).nudge).toBeNull()
})

test("a turn no one's words wait on isn't sent back for a refused say", () => {
  const t = newTurn(thread)
  absorb(t, [say("a", "Filler."), answered("a", true)])
  expect(absorb(t, [ended("")]).nudge).not.toBe(UNSENT)
})

// Dec 10: messages sent into turns as "now" cut printers_print mid-upload and threw away
// support checks; a steer waits for the tool call under way.
test("a steer waits for a tool call under way, unless it's hung", () => {
  const t = newTurn(thread)
  expect(steerPriority(t)).toBe("now")
  absorb(t, [say("p", "Starting.")])
  expect(steerPriority(t)).toBe("next")
  expect(steerPriority(t, Date.now() + TOOL_HOLDS_STEER_MS + 1)).toBe("now")
  absorb(t, [answered("p", false)])
  expect(steerPriority(t)).toBe("now")
})
