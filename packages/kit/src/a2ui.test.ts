import { expect, test } from "bun:test"

import { mcpApp } from "./a2ui.ts"

const pathsOf = (messages: readonly unknown[]) =>
  JSON.stringify(messages).match(/"paths":(\{[^}]*\})/u)?.[1]

test("an MCP App binds its tool input and its tool result to the widget's data, each when asked for", () => {
  expect(pathsOf(mcpApp("x", { title: "X", html: "" }))).toBeUndefined()
  expect(pathsOf(mcpApp("x", { title: "X", html: "", toolInput: "/input" }))).toBe(
    '{"toolInput":"/input"}',
  )
  expect(pathsOf(mcpApp("x", { title: "X", html: "", toolResult: "/" }))).toBe(
    '{"toolResult":"/"}',
  )
})
