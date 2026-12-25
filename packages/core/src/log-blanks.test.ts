// A made-up number (219-09-9999) in the logs programs write on a host: blanked where it lies.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterAll, expect, test } from "bun:test"

import { logBlanker } from "./log-blanks.ts"

const root = mkdtempSync(path.join(os.tmpdir(), "log-blanks-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})
const D = "219-09-9999"
const put = (file: string, text: string) => {
  const at = path.join(root, file)
  mkdirSync(path.dirname(at), { recursive: true })
  writeFileSync(at, text)
  return at
}

test("sessions, scripts' and extensions' logs are blanked in place, as they grow", async () => {
  const line = `${JSON.stringify({ toolUseResult: { stdout: `é id ${D}\n` } })}\n`
  const files = [
    "accounts/claude/a/projects/-x/s.jsonl",
    "accounts/claude/a/projects/-x/s/subagents/b.jsonl",
    "accounts/claude/a/projects/-x/s/tool-results/c.txt",
    "home/.claude/projects/-x/s.jsonl",
    "home/.codex/sessions/2026/r.jsonl",
    "extensions/e/log",
    "host/scripts/s-1/log",
    "tmp/-x/s/tasks/b.output",
  ].map((f) => put(f, line))
  const memory = put("home/.claude/projects/-x/memory/note.md", line)
  const look = logBlanker(root, path.join(root, "home"), path.join(root, "tmp"))
  expect(await look()).toBe(9 * files.length)
  const blank = line.replace(D, "XXX-XX-XXXX")
  for (const f of files) {
    expect(readFileSync(f, "utf-8")).toBe(blank)
  }
  expect(readFileSync(memory, "utf-8")).toBe(line)
  // Cut between two looks, its name in one and its number in the next.
  const [grown = ""] = files
  appendFileSync(grown, "SSN: 2190")
  expect(await look()).toBe(0)
  appendFileSync(grown, "99999\n")
  expect(await look()).toBe(9)
  expect(readFileSync(grown, "utf-8")).toBe(`${blank}SSN: XXXXXXXXX\n`)
  expect(await look()).toBe(0)
})

test("one across two pieces of a long file is blanked", async () => {
  const pad = "x".repeat(1024 * 1024 - 6)
  const file = put("extensions/long/log", `${pad} ${D}\n${pad}`)
  await logBlanker(root, path.join(root, "home"), path.join(root, "tmp"))()
  expect(readFileSync(file, "utf-8")).toBe(`${pad} XXX-XX-XXXX\n${pad}`)
})
