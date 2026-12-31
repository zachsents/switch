// Dec 21: "No tool task_block" and "No tool expect", then a search, in turn after turn: a name
// that's nearly a tool's is answered with the tool itself.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type { Tool } from "@modelcontextprotocol/server"

import {
  commonLines,
  definition,
  gistLine,
  mostCalledRead,
  near,
  noTool,
  oftenLines,
  rankedRead,
  signature,
} from "./listing.ts"

const tool = (
  name: string,
  properties: NonNullable<Tool["inputSchema"]["properties"]> = {},
  required: string[] = [],
): Tool => ({
  name,
  description: name,
  inputSchema: { type: "object", properties, required },
})

const text = { type: "string" }
const TOOLS = [
  tool("autonomy_expect", { by: text, what: text, bypass: text }, ["what"]),
  tool("history_search", { words: text }),
  tool("shop_search", { words: text }),
  tool("scripts_set", { purpose: { type: "string", enum: ["job", "watch"] } }, ["purpose"]),
]

test("a common tool reads as its call, the needed arguments first", () => {
  expect(TOOLS.map(signature)[0]).toBe("autonomy_expect(what, by?)")
  expect(TOOLS.map(signature)[3]).toBe("scripts_set(purpose: job|watch)")
  expect(commonLines(TOOLS, [])).toHaveLength(3)
})

// Dec 24: listed as (id?, query?, minutes?), autonomy_wait was called with minutes alone, 33 times in
// four days.
test("a wait is listed as needing an id or a query", () => {
  const wait = tool("autonomy_wait", { id: text, query: { type: "object" }, minutes: text })
  expect(signature(wait)).toBe("autonomy_wait(id | query, minutes?)")
  expect(commonLines([wait], [])[0]).toContain("Never `minutes` alone")
})

test("a name without its app, or with another's, finds the one tool it fits", () => {
  expect(near(TOOLS, "expect")?.name).toBe("autonomy_expect")
  expect(near(TOOLS, "brain_history_search")?.name).toBe("history_search")
  expect(near(TOOLS, "mcp__apps__scripts_set")?.name).toBe("scripts_set")
  expect(near(TOOLS, "search")).toBeNull()
})

test("a call of no tool says which was meant", () => {
  expect(noTool(TOOLS, "expect")).toContain("it's autonomy_expect: {")
  expect(noTool(TOOLS, "autonomy_task_block")).toContain("call mcp__switch__task_block")
  for (const asked of ["task_stage", "mcp__switch__task_stage", "autonomy_task_stage"]) {
    expect(noTool(TOOLS, asked)).toContain("call mcp__switch__task_stage itself")
  }
  expect(noTool(TOOLS, "brain_sql")).toBe("No tool brain_sql")
})

// Dec 23: columns were guessed in most failed queries, as this line named the sources alone.
test("brain_query's line lists each source's own columns", () => {
  const line = commonLines(
    [tool("brain_query", { from: text })],
    [
      {
        name: "work",
        description: "",
        select: "",
        columns: ["thread", "n"],
        order: "n",
        depends: [],
      },
    ],
  )
  expect(line[0]).toContain("work [thread]")
})

// Dec 30: 466 searches in 205 sessions, a fifth of them for a few of the extensions' tools.
test("the tools called most are listed a line each, but the common ones and those a line can't hold", () => {
  const long = { ...tool("shop_long"), description: "x".repeat(5000) }
  const all = [...TOOLS, long]
  const find = (name: string) => all.find((t) => t.name === name)
  expect(oftenLines(["scripts_set", "shop_long", "shop_gone", "shop_search"], find)).toEqual([
    "- shop_search(words?): shop_search",
  ])
  const said = { ...tool("shop_find"), description: "Finds an order.\nBy its number, or words." }
  expect(gistLine(said)).toBe("- shop_find(): Finds an order.")
})

test("a tool is told without what only a client reads", () => {
  const t = tool("shop_find", { words: { type: "object", additionalProperties: true } }, ["words"])
  const told = definition({ ...t, annotations: { readOnlyHint: true }, _meta: { ui: {} } })
  expect(told).toBe(JSON.stringify(tool("shop_find", { words: { type: "object" } }, ["words"])))
})

test("last week's calls rank the tools by the threads that called them, and the latest ranking is read", () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, payload TEXT)")
  db.run("CREATE INDEX events_type ON events (type, seq)")
  db.run("CREATE INDEX events_time ON events (time)")
  const week = 7 * 24 * 3600 * 1000
  const put = (time: number, type: string, payload: object) =>
    db
      .query("INSERT INTO events (time, type, payload) VALUES (?, ?, ?)")
      .run(time, type, JSON.stringify(payload))
  const called = (time: number, thread: string, name: string) =>
    put(time, "turn.tool", { thread, name: "mcp__apps__call_tool", input: { name } })
  expect(rankedRead.run(db)).toBeNull()
  called(1, "old", "gone_tool")
  called(week, "a", "one_thread")
  called(week, "a", "one_thread")
  called(week, "a", "two_threads")
  called(week, "b", "two_threads")
  put(week, "turn.tool", { thread: "a", name: "Bash", input: { command: "ls" } })
  called(2 * week, "a", "this_week")
  const names = mostCalledRead.run(db, 2 * week)
  expect(names).toEqual(["two_threads", "one_thread"])
  put(2 * week, "gateway.tools_ranked", { week: 2 * week, names })
  expect(rankedRead.run(db)).toEqual({ week: 2 * week, names })
})
