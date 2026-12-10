import { describe, expect, test } from "bun:test"

import { builtIns } from "./built-ins.ts"

const TOOLS = ["Bash", "Read", "Edit"]

describe("builtIns", () => {
  test("a task that may not delegate still gets subagents", () => {
    expect(builtIns({ tools: TOOLS, mode: "bypassPermissions", delegate: false })).toEqual([
      ...TOOLS,
      "Agent",
    ])
  })

  test("a thread that may delegate gets subagents", () => {
    expect(builtIns({ tools: TOOLS, mode: "bypassPermissions", delegate: true })).toEqual([
      ...TOOLS,
      "Agent",
    ])
  })

  test("a narrowed reviewer gets subagents bound to its own tools", () => {
    expect(builtIns({ tools: ["Read"], mode: "dontAsk", delegate: false })).toEqual([
      "Read",
      "Agent",
    ])
  })

  test("Agent is never listed twice", () => {
    expect(builtIns({ tools: ["Read", "Agent"], mode: "dontAsk", delegate: false })).toEqual([
      "Read",
      "Agent",
    ])
  })

  test("a thread with no tools gets none", () => {
    expect(builtIns({ tools: [], mode: "dontAsk", delegate: false })).toEqual([])
    expect(builtIns({ tools: [], mode: "dontAsk", delegate: true })).toEqual([])
  })
})
