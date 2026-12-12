// Dec 12: GPT-6.3 Astra, on the user's Codex subscription only, was reached by hand-rolled
// `codex exec` scripts. A task asked to run on it names it, and it runs on Codex whatever the profile.
import { claude, codex, priceOf, tiers } from "@switch/models"
import { expect, test } from "bun:test"

import { toArgs } from "./delegate.ts"
import { inShare, overflowRoute, route } from "./route.ts"
import { rateLimitEvent } from "./codex.ts"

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

test("overflow keeps the tier on the other subscription, and leaves a pinned account alone", () => {
  expect(overflowRoute(route("heavy", claude), "codex")).toEqual({
    provider: "codex",
    id: "gpt-6.3-astra",
  })
  expect(overflowRoute(route("light", claude), "codex")).toEqual({
    provider: "codex",
    id: tiers.codex.light.id,
  })
  expect(overflowRoute(route("sonnet", claude), "codex")).toEqual({
    provider: "codex",
    id: tiers.codex.mid.id,
  })
  expect(overflowRoute(route("claude-opus-5-5", claude), "codex")?.id).toBe("gpt-6.3-astra")
  expect(overflowRoute(route("astra", claude), "codex")).toBeNull()
  expect(overflowRoute({ provider: "claude", id: "opus", account: "a" }, "codex")).toBeNull()
})

test("neon runs on Antigravity whatever the profile", () => {
  expect(route("neon", claude)).toEqual({ provider: "antigravity", id: "gemini-4-neon" })
})

test("a share takes its fraction of ids, the same answer each time, and none once it ends", () => {
  const now = Date.now()
  const share = { fraction: 0.3, until: now + 1000, model: "astra" }
  const ids = Array.from({ length: 4000 }, (_, i) => `task-${i}`)
  const taken = ids.filter((id) => inShare(id, share, now)).length / ids.length
  expect(taken).toBeGreaterThan(0.27)
  expect(taken).toBeLessThan(0.33)
  expect(ids.map((id) => inShare(id, share, now))).toEqual(ids.map((id) => inShare(id, share, now)))
  expect(ids.some((id) => inShare(id, share, now + 1000))).toBe(false)
  expect(ids.some((id) => inShare(id, { ...share, fraction: 0 }, now))).toBe(false)
})

test("a full Codex window with credits left isn't a limit; without them, or refused, it is", () => {
  const full = {
    primary: { usedPercent: 100, windowDurationMins: 10_080, resetsAt: 2_000_000_000 },
  }
  const credits = { hasCredits: true, unlimited: false, balance: "62500.0000" }
  expect(rateLimitEvent({ ...full, credits }).rate_limit_info).toMatchObject({
    status: "allowed",
    isUsingOverage: true,
  })
  expect(
    rateLimitEvent({ ...full, credits: { ...credits, balance: "0" } }).rate_limit_info?.status,
  ).toBe("rejected")
  expect(
    rateLimitEvent({ ...full, credits, rateLimitReachedType: "limit" }).rate_limit_info?.status,
  ).toBe("rejected")
})
