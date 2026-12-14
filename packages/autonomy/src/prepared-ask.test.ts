// An approval's `send` is the call Approve will make, found among the tools listed as it's made: an
// agent that gave the gateway's own name ("apps") as its app, or its app twice, made a card whose
// Approve called no one (Dec 3: "No app apps"; "browser" + "browser_act" broke off).
import { expect, test } from "bun:test"

import { itemCall } from "./prepared-ask.ts"
import type { ToolAt } from "./prepared-ask.ts"

const listed = new Set(["browser_act", "mail_send_reply", "printers_print"])
const at: ToolAt = (name) => {
  if (!listed.has(name)) {
    return null
  }
  const [app = "", ...rest] = name.split("_")
  return { app, tool: rest.join("_") }
}
const args = { session: "swa", op: "click" }

test("a send naming its app twice calls the tool as listed", () => {
  expect(itemCall({ app: "browser", tool: "browser_act", args }, at)).toEqual({
    app: "browser",
    tool: "act",
    args,
  })
})

test("a send no listed tool answers is refused as it's made", () => {
  expect(() => itemCall({ app: "apps", tool: "act", args }, at)).toThrow(/no app connected/u)
  expect(() => itemCall({ app: "browser", tool: "click", args }, at)).toThrow(/browser_click/u)
})
