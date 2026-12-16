// Dec 16: status asked for a log file that wasn't there and the ENOENT was filed as the extension
// failing. A job or file the caller named that can't be read is a refusal, not an error.
import { expect, test } from "bun:test"

import { tail, Unreadable } from "./jobs.ts"

test("a log file that isn't there is the caller's refusal", () => {
  expect(() => tail("/nonexistent/switch/extension.log", 5)).toThrow(Unreadable)
})

test("a folder given as a log is the caller's refusal", () => {
  expect(() => tail("/tmp", 5)).toThrow(Unreadable)
})
