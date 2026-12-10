// A warning is an error only when its own words say something failed, never a name it carries.
import { expect, test } from "bun:test"

import { saysFailed } from "./errors.ts"

test("a failure's word inside an id or a path isn't a failure", () => {
  expect(saysFailed("slow start: fix-read-errors-6801d6 waited 5.5 s for its lock")).toBe(false)
  expect(saysFailed("slow start: x on mac:claude-1 in 7.6 s: realpath 6.7")).toBe(false)
  expect(saysFailed("tailing /var/log/errors.log")).toBe(false)
})

test("a warning that says it failed still is one", () => {
  expect(saysFailed("The core's want failed")).toBe(true)
  expect(saysFailed("fix-read-errors-6801d6: Error: EIO")).toBe(true)
  expect(saysFailed("Can't read the token")).toBe(true)
  expect(saysFailed("printer timed out")).toBe(true)
})
