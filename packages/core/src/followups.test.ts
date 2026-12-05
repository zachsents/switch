// A short follow-up is read against what was just said in its space. Dec 1, a shop space: "how long do the
// rods need to be for the new winder" → 150 mm; then "why so long ?" ran at effort low and was
// answered about a print a wake had started between the two, and "where are the diagrams from
// before" about another space's diagrams, listed in Elsewhere just above it.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"

import { messageReplies, messages, messageSenders, SpaceId, user } from "@switch/brain"
import type { Effort } from "@switch/brain"
import { Models, ModelError } from "@switch/models"
import type { Input, ModelsShape, Question } from "@switch/models"

import { effortOf, lastLines } from "./preread.ts"

const SHOP = SpaceId.make("shop")

const shop = () => {
  const db = new Database(":memory:")
  for (const p of [messages, messageSenders, messageReplies, user]) {
    db.run(p.create)
  }
  const post = db.query(
    "INSERT INTO messages (seq, time, space, source, text) VALUES (?, 0, ?, ?, ?)",
  )
  post.run(2_489_722, "shop", "app", "how long do the rods need to be for the new winder")
  post.run(2_489_837, "shop", "agent", "150 mm each, 8 mm steel rod, one per stand.")
  post.run(2_490_026, "hardware-exploration", "agent", "two pictures: 1. the hood")
  post.run(2_490_983, "shop", "app", "why so long ?")
  return db
}

test("the last lines are the space's own, before the message, its words left out", () => {
  const db = shop()
  const rods = [
    "- the user: how long do the rods need to be for the new winder",
    "- Switch: 150 mm each, 8 mm steel rod, one per stand.",
  ]
  expect(lastLines(db, SHOP, { limit: 4, chars: 300, before: 2_490_983 })).toEqual(rods)
  expect(lastLines(db, SHOP, { limit: 4, chars: 300, answering: "why so long ?" })).toEqual(rods)
  // A reply's quote around it still leaves it out; other words don't.
  expect(
    lastLines(db, SHOP, { limit: 4, chars: 300, answering: "(Replying…)\n\nwhy  so long ?" }),
  ).toEqual(rods)
  expect(lastLines(db, SHOP, { limit: 4, chars: 300, answering: "hello" })).toHaveLength(3)
})

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

/** The effort read with the decision model answering `effort` and `follows` as given. */
const effort = async (said: Effort, follows: "yes" | "no", recent: readonly string[]) => {
  let item = ""
  const models: ModelsShape = {
    routed: () => Effect.succeed({ provider: "gateway", id: "luna" }),
    keyed: Effect.succeed(true),
    complete: none,
    completeOn: none,
    image: none,
    embed: none,
    decide: (input: Input, questions: Readonly<Record<string, Question>>) => {
      ;({ item } = input)
      return Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const choice = n === "effort" ? said : follows
            return [n, { choice, probabilities: { [choice]: 1 } }]
          }),
        ),
        ms: 0,
        cost: 0,
      })
    },
  }
  const runtime = ManagedRuntime.make(Layer.succeed(Models, models))
  try {
    const r = await runtime.runPromise(
      effortOf("why so long ?", { rules: "", fallback: "medium" }, recent),
    )
    return { effort: r.effort, item }
  } finally {
    await runtime.dispose()
  }
}

test("a follow-up is never below the default; the read sees the lines it follows", async () => {
  const recent = lastLines(shop(), SHOP, { limit: 4, chars: 300, before: 2_490_983 })
  const followUp = await effort("low", "yes", recent)
  expect(followUp.effort).toBe("medium")
  expect(followUp.item).toContain("150 mm each")
  const hard = await effort("high", "yes", recent)
  expect(hard.effort).toBe("high")
  const alone = await effort("low", "no", recent)
  expect(alone.effort).toBe("low")
  const first = await effort("low", "yes", [])
  expect(first.effort).toBe("low")
})
