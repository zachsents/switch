import { expect, test } from "bun:test"

import { flushErrors, reportError, sendErrorsTo } from "./errors.ts"
import type { ErrorReport } from "./errors.ts"

test("an error counted before the process says its machine and release goes with them", async () => {
  // A process's start: what it logs before it says where reports go (the core's login checks run
  // before its reporter is wired) waits, and has no machine or release of its own yet.
  sendErrorsTo(() => false, { machine: "", version: "" })
  reportError({ surface: "core", message: "Claude login: refresh failed at the start" })
  reportError({
    surface: "host",
    message: "A host's own, sent through the core",
    machine: "laptop-b",
    version: "r1",
  })
  const sent: ErrorReport[] = []
  sendErrorsTo(
    (reports) => {
      sent.push(...reports)
      return true
    },
    { machine: "server-a", version: "r2" },
  )
  await flushErrors()
  expect(sent.find((r) => r.surface === "core")).toMatchObject({
    machine: "server-a",
    version: "r2",
  })
  expect(sent.find((r) => r.surface === "host")).toMatchObject({
    machine: "laptop-b",
    version: "r1",
  })
})
