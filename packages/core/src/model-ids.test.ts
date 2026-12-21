// Dec 21: Opus 5.6 and Sonnet 5.6 came out, priced as 5.5; Haiku stays 5.5. Switch runs only the
// newest generation, so the Gateway's completion models are those, and every default profile's
// Gateway roles are among them (a default that names one the core refuses can't be selected).
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

import { defaultProfiles, modelName, priceOf, tiers } from "@switch/models"

import { completionModels } from "./profiles.ts"

test("the Gateway's completion models are the newest Claude generation", () => {
  expect(completionModels).toEqual([
    "anthropic/claude-haiku-5.5",
    "anthropic/claude-sonnet-5.6",
    "anthropic/claude-opus-5.6",
  ])
})

test("every default profile's Gateway completion role is one the core accepts", () => {
  for (const profile of defaultProfiles) {
    for (const role of ["triage", "gate"] as const) {
      const m = profile.roles[role]
      if (m.provider === "gateway") {
        expect(completionModels).toContain(m.id)
      }
    }
  }
})

test("the desktop's completion choices match the core's", () => {
  const rust = readFileSync(
    path.join(import.meta.dir, "../../../apps/desktop/src/settings/role_choices.rs"),
    "utf-8",
  )
  const line = rust.split("\n").find((l) => l.startsWith("const COMPLETION_MODELS"))
  expect(line).toBeDefined()
  expect([...(line ?? "").matchAll(/"(?<id>[^"]+)"/gu)].map((m) => m.groups?.id)).toEqual(
    completionModels,
  )
})

test("Claude's tiers run through Claude Code's aliases, and 5.6 reads and prices as itself", () => {
  expect([tiers.claude.heavy.id, tiers.claude.mid.id, tiers.claude.light.id]).toEqual([
    "opus",
    "sonnet",
    "haiku",
  ])
  expect(modelName("claude-opus-5-6")).toBe("Opus 5.6")
  expect(modelName("claude-sonnet-5-6[1m]")).toBe("Sonnet 5.6")
  expect(modelName("claude-haiku-5-5")).toBe("Haiku 5.5")
  expect(priceOf("opus")).toEqual(tiers.claude.heavy.price)
  expect(tiers.claude.heavy.price).toMatchObject({ input: 4, output: 20 })
  expect(tiers.claude.mid.price).toMatchObject({ input: 2, output: 10 })
})
