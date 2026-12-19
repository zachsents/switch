// A core's canary waits for the last deploy's app build only when that build runs on the core's own
// machine. On Dec 18 a Linux core's canary sat 15 min behind the last release's app build, which
// ran on a remote Mac and took nothing from the canary.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const text = readFileSync(path.join(import.meta.dir, "ship.sh"), "utf-8")
const fn = /^app_builds_here\(\) \{\n[\s\S]*?\n\}$/mu.exec(text)?.[0] ?? ""

const here = (os: string, builders: string) =>
  Bun.spawnSync(["sh", "-c", `OS=$1 BUILDERS=$2\n${fn}\napp_builds_here`, "sh", os, builders])
    .exitCode === 0

test("the canary's wait on the app lane is conditional on a local build", () => {
  expect(fn).not.toBe("")
  expect(text).toContain('! app_builds_here || lk 900 "$S/app.lock" true')
  expect(text).not.toMatch(/^\s*lk 900 "\$S\/app\.lock" true/mu)
})

test("app builds here only on a Mac without remote builders, or with local named", () => {
  expect(here("Linux", "macmini")).toBe(false)
  expect(here("Linux", "")).toBe(false)
  expect(here("Darwin", "")).toBe(true)
  expect(here("Darwin", "local")).toBe(true)
  expect(here("Darwin", "macmini")).toBe(false)
  expect(here("Linux", "macmini local")).toBe(true)
})
