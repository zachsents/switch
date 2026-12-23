import { expect, test } from "bun:test"

import { markdownHtml } from "./render.ts"

test("a document's hard-wrapped lines join", () => {
  expect(markdownHtml("one\ntwo", () => null)).toBe("<p>one\ntwo</p>\n")
})
