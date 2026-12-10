// On a Mac, agents' turns and their builds run at utility; an extension runs above them so it
// answers while a build runs, unless it computes in its own processes (`heavy`): then with them.
// On Dec 10 both shared utility, and the Mac mini's builds starved the extensions.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { launched } from "@switch/agent"
import { runsAbove } from "./host.ts"

const dir = mkdtempSync(path.join(tmpdir(), "host-tier-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const pkg = (name: string, extension: Record<string, unknown>) => {
  const at = path.join(dir, name)
  mkdirSync(at)
  writeFileSync(
    path.join(at, "package.json"),
    JSON.stringify({ name, version: "1.0.0", extension: { name, main: "main.ts", ...extension } }),
  )
  return at
}

test("an extension runs above agents' work unless it's heavy", () => {
  expect(runsAbove(pkg("printers", {}))).toBe(true)
  expect(runsAbove(pkg("analysis", { heavy: true }))).toBe(false)
  expect(runsAbove(path.join(dir, "missing"))).toBe(false)
  // Above is unclamped; with agents' work, utility on a Mac.
  expect(launched(["bun", "main.ts"], true)).toEqual(["bun", "main.ts"])
  if (process.platform === "darwin") {
    expect(launched(["bun", "main.ts"], false).slice(0, 3)).toEqual([
      "/usr/sbin/taskpolicy",
      "-c",
      "utility",
    ])
  }
})
