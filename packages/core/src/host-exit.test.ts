import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, expect, test } from "bun:test"

import { askedToStop, logFromOf, runTail } from "./host.ts"

const dirs: string[] = []
const logIn = (text: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "host-exit-"))
  dirs.push(dir)
  const file = path.join(dir, "log")
  writeFileSync(file, text)
  return file
}
afterEach(() => {
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

test("a stop or restart it was asked for isn't a crash; an exit nobody asked for is", () => {
  expect(askedToStop("Exited 143")).toBe(true)
  expect(askedToStop("Exited 130")).toBe(true)
  expect(askedToStop("Exited 129")).toBe(true)
  expect(askedToStop("Exited 137")).toBe(false)
  expect(askedToStop("Exited 1")).toBe(false)
  expect(askedToStop("Exited -1")).toBe(false)
  expect(askedToStop("Stopped answering")).toBe(false)
})

test("an exit's stack is what that run wrote to its log, none of an older run's", () => {
  const log = logIn("Launch failed: Chrome exited\n")
  const from = Bun.file(log).size
  expect(runTail(log, from)).toBe("")
  appendFileSync(log, "listening\nTypeError: x is undefined\n")
  expect(runTail(log, from)).toBe("listening\nTypeError: x is undefined")
})

test("a log made anew since the run started is all its own", () => {
  const log = logIn("new\n")
  expect(runTail(log, 10_000)).toBe("new")
})

test("a run taken up from a host before starts where its record says, else by the log's age", () => {
  const log = logIn("Launch failed (Dec 13)\n")
  const { size } = Bun.file(log)
  expect(logFromOf(log, { logFrom: 3, started: "Wed Dec 16 19:00:00 2026" })).toBe(3)
  // Last written three days before the run started: none of it is the run's.
  const old = new Date("2026-12-13T16:53:00").getTime() / 1000
  utimesSync(log, old, old)
  expect(logFromOf(log, { started: "Wed Dec 16 19:00:00 2026" })).toBe(size)
  // Written since: it may all be the run's.
  expect(logFromOf(log, { started: "Wed Dec 10 19:00:00 2026" })).toBe(0)
})
