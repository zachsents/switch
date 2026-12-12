// Dec 12: GPT-6.3 Astra, on the user's Codex subscription only, was reached by hand-rolled
// `codex exec` scripts. A task asked to run on it names it, and it runs on Codex whatever the profile.
import { claude, codex, priceOf, tiers } from "@switch/models"
import { expect, test } from "bun:test"

import { toArgs } from "./delegate.ts"
import { route } from "./route.ts"

test("astra runs GPT-6.3 Astra on Codex, whatever the profile", () => {
  for (const profile of [claude, codex, "claude" as const]) {
    expect(route("astra", profile)).toEqual({ provider: "codex", id: "gpt-6.3-astra" })
    expect(route("Astra", profile)).toEqual({ provider: "codex", id: "gpt-6.3-astra" })
    expect(route("gpt-6.3-astra", profile)).toEqual({ provider: "codex", id: "gpt-6.3-astra" })
    expect(route("codex:gpt-6.3-astra", profile)).toEqual({
      provider: "codex",
      id: "gpt-6.3-astra",
    })
  }
})

test("Codex's heavy tier is GPT-6.3 Astra, priced", () => {
  expect(tiers.codex.heavy.id).toBe("gpt-6.3-astra")
  expect(route("heavy", codex)).toEqual({ provider: "codex", id: "gpt-6.3-astra" })
  expect(priceOf("gpt-6.3-astra")).not.toBeNull()
  expect(priceOf("gpt-6-astra")).not.toBeNull()
})

test("other names keep their meaning", () => {
  expect(route("heavy", claude)).toEqual({ provider: "claude", id: "opus" })
  expect(route("constructor", claude)).toEqual({ provider: "claude", id: "constructor" })
})

test("delegate_task takes the model a task runs on", () => {
  const args = toArgs({ task: "review the design", model: "astra" })
  expect(typeof args === "string" ? args : args.model).toBe("astra")
  const plain = toArgs({ task: "review the design" })
  expect(typeof plain === "string" ? plain : plain.model).toBeNull()
})
