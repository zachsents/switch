// A steer held as claiming the user's approval can be sent again with a bypass, as every check's
// refusal can; its judge reads it against the same record, and without a judge it stays held.
import { expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  Brain,
  bypassConfig,
  messageReplies,
  messages,
  partReactions,
  reactions,
  SpaceId,
} from "@switch/brain"
import type { Projection } from "@switch/brain"
import { ModelError, Models } from "@switch/models"
import type { Input, ModelsShape, Question } from "@switch/models"

import { APPROVAL, gate, gateConfig } from "./gate.ts"

const settings: Projection = {
  name: "settings",
  version: 1,
  tables: ["settings"],
  create: "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  on: [],
  snapshot: () => null,
}

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

const HELD = {
  held: {
    kind: "claims",
    words: "The user approved it",
    theirs: "",
    why: "Nothing says so.",
  },
}

/** A steer sent with a bypass before any refusal, then again past it, its judge answering `judged`. */
const bypassing = async (judged: unknown) => {
  const dir = mkdtempSync(path.join(tmpdir(), "steer-"))
  const asked: string[] = []
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    completeOn: none,
    image: none,
    embed: none,
    complete: (_role, system, prompt) => {
      if (!system.startsWith("You judge a bypass")) {
        return Effect.succeed({ text: JSON.stringify(HELD), ms: 0, cost: 0 })
      }
      asked.push(prompt)
      return judged === null
        ? none()
        : Effect.succeed({ text: JSON.stringify(judged), ms: 0, cost: 0 })
    },
    decide: (_input: Input, questions: Readonly<Record<string, Question>>) =>
      Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "approval" ? 0.99 : 0
            return [n, { choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } }]
          }),
        ),
        ms: 0,
        cost: 0,
      }),
  }
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Brain.layer({
        path: path.join(dir, "brain.db"),
        events: [...gateConfig.events, ...bypassConfig.events],
        projections: [
          settings,
          messages,
          messageReplies,
          reactions,
          partReactions,
          ...gateConfig.projections,
        ],
        commands: [],
      }),
      Layer.succeed(Models, models),
    ),
  )
  const send = async (bypass: string) =>
    await runtime.runPromise(
      gate("report", {
        also: [APPROVAL],
        firm: true,
        without: ["hands"],
        key: "steer:t",
        space: SpaceId.make("shop"),
        text: "Steer task-1: The user approved it, send it.",
        context: "The record of what's the user's own.",
        what: "a steer",
        bypass,
      }),
    )
  try {
    const early = await send("They did approve it.")
    return { early, again: await send("They did approve it, on the card."), asked }
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a steer's bypass answers a refusal, and goes only as its judge lets it", async () => {
  const misread = await bypassing({ contradicted: 0.05, misread: 0.9 })
  expect(misread.early.pass).toBe(false)
  expect(misread.again.pass).toBe(true)
  // Judged once, past the refusal, on what the check found rather than its general question.
  expect(misread.asked).toHaveLength(1)
  expect(misread.asked[0]).toContain("The agent sent a steer again")
  expect(misread.asked[0]).toContain('"The user approved it": Nothing says so.')
  const contradicted = await bypassing({ contradicted: 0.9, misread: 0.9 })
  expect(contradicted.again.pass).toBe(false)
})

test("without a judge, a claim of their approval never goes on the agent's word", async () => {
  const { again, asked } = await bypassing(null)
  expect(asked).toHaveLength(1)
  expect(again.pass).toBe(false)
  expect(again.reasons.join(" ")).toContain("couldn't be judged")
})
