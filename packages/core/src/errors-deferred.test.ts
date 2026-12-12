// A script that ends on 75 (EX_TEMPFAIL, a guard's "come back later") deferred: no error.
import { expect, test } from "bun:test"

import { failedCode } from "./errors.ts"
import { DEFERRED } from "./scripts.ts"

test("a script's exit is a failure unless it ended well or deferred", () => {
  expect(failedCode({ code: 0, tail: "" })).toBe(null)
  expect(failedCode({ code: DEFERRED, tail: "come back later" })).toBe(null)
  expect(failedCode({ code: 1, tail: "boom" })).toBe(1)
  expect(failedCode({ code: 2 })).toBe(2)
  expect(failedCode({ tail: "" })).toBe(null)
  expect(failedCode(null)).toBe(null)
})
