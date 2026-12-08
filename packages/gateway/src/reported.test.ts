// An extension's error event becomes a report under the surface it names (the browser's Chrome half
// names `chrome:<its name>`), carrying its test mark, else under `extension:<name>`.
import { expect, test } from "bun:test"
import { flushErrors, sendErrorsTo } from "@switch/brain"
import type { ErrorReport } from "@switch/brain"

import { reportedBy } from "./gateway.ts"

test("an error event lands as the surface it names, with its test mark", async () => {
  const sent: ErrorReport[] = []
  sendErrorsTo(
    (reports) => {
      sent.push(...reports)
      return true
    },
    { machine: "server-a", version: "dev" },
  )
  reportedBy("browser", "browser.extension_error", {
    machine: "mac-a",
    source: "worker",
    message: "Test error from the Chrome extension",
    stack: "",
    version: "1.2",
    surface: "chrome:switch",
    test: true,
  })
  reportedBy("clock", "clock.error", { message: "Clock stopped" })
  reportedBy("browser", "browser.tab_error", { message: "Tab gone", machine: "mac-a" })
  await flushErrors()
  const of = (message: string) => sent.find((r) => r.message === message)
  expect(of("Test error from the Chrome extension")).toMatchObject({
    surface: "chrome:switch",
    machine: "mac-a",
    test: true,
  })
  expect(of("Clock stopped")?.surface).toBe("extension:clock")
  expect(of("Clock stopped")?.test).toBeUndefined()
  expect(of("Tab gone")?.surface).toBe("extension:browser/tab")
})
