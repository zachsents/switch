import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, SpaceId } from "@switch/brain"
import type { Projection } from "@switch/brain"
import { ModelError, Models } from "@switch/models"
import type { Input, ModelsShape, Question } from "@switch/models"

import { gate, gateConfig, LAST, reading, takenUp } from "./gate.ts"

// Nov 27: `once` read the refusal's names through jsonOf, which finds only an object, so a cut
// redraft was asked again (a 309-character reply cut to 272, sent back as long twice).
test("a redraft cut after a long refusal isn't asked long again", () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE gate_decisions (id TEXT PRIMARY KEY, exit TEXT NOT NULL, key TEXT NOT NULL,
    space TEXT NOT NULL, acted TEXT NOT NULL, pass INTEGER NOT NULL, digest TEXT NOT NULL,
    time INTEGER NOT NULL, cost REAL NOT NULL, outcome TEXT)`)
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)",
  )
  const draft = "x".repeat(300)
  db.run(
    `INSERT INTO gate_decisions VALUES ('d1', 'reply', 'reply:t', 'home', '["long"]', 0, 'a', 1000, 0, NULL)`,
  )
  db.query("INSERT INTO events (id, payload) VALUES ('gate:d1', ?)").run(
    JSON.stringify({ text: draft }),
  )
  expect(takenUp(db, "reply", "reply:t", "x".repeat(260), 2000)).toEqual(["long"])
  expect(takenUp(db, "reply", "reply:t", "x".repeat(290), 2000)).toEqual([])
  expect(takenUp(db, "reply", "reply:other", "x".repeat(260), 2000)).toEqual([])
  // A decision after this one isn't what it answers.
  expect(takenUp(db, "reply", "reply:t", "x".repeat(260), 900)).toEqual([])
})

const settings: Projection = {
  name: "settings",
  version: 1,
  tables: ["settings"],
  create: "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  on: [],
  snapshot: () => null,
}

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

// Dec 1, 20:28-20:36: a reply question sent every reply in a space back, one turn's four times, and
// the user got nothing. Past two bounces, a reply goes as sent; the second bounce says so.
test("a reply sent back twice goes the third time, and the second bounce says it will", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-"))
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    complete: none,
    completeOn: none,
    image: none,
    embed: none,
    decide: (_input: Input, questions: Readonly<Record<string, Question>>) =>
      Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "cause" ? 0.99 : 0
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
        events: [...gateConfig.events],
        projections: [settings, ...gateConfig.projections],
        commands: [],
      }),
      Layer.succeed(Models, models),
    ),
  )
  const send = async (key: string, firm = false) =>
    await runtime.runPromise(
      gate("reply", {
        key,
        space: SpaceId.make("home"),
        text: `The printer paused; I resumed it. ${key}`,
        context: "",
        firm,
      }),
    )
  try {
    const first = await send("reply:t")
    expect(first.pass).toBe(false)
    expect(first.reasons).not.toContain(LAST)
    const second = await send("reply:t")
    expect(second.pass).toBe(false)
    expect(second.reasons).toContain(LAST)
    const third = await send("reply:t")
    expect(third.pass).toBe(true)
    // What it counts starts over once one goes.
    const after = await send("reply:t")
    expect(after.pass).toBe(false)
    // A woken say no one waits on never goes through for its bounces.
    const woken = [
      await send("reply:w", true),
      await send("reply:w", true),
      await send("reply:w", true),
    ]
    expect(woken.map((v) => v.pass)).toEqual([false, false, false])
    expect(woken.flatMap((v) => v.reasons)).not.toContain(LAST)
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Dec 13, 18:40-20:00: freshStatus and promise withheld, so a reply about a task's state, read that
// very turn, was sent back up to 32 times in a row, bypass or not, while the user asked "hello??".
// They object like any other question now: past two bounces the reply goes, as does a bare status
// line the pattern guard stops.
test("a status objection or a status line goes past its bounces", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-"))
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    complete: none,
    completeOn: none,
    image: none,
    embed: none,
    decide: (_input: Input, questions: Readonly<Record<string, Question>>) =>
      Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "freshStatus" || n === "promise" ? 0.99 : 0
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
        events: [...gateConfig.events],
        projections: [settings, ...gateConfig.projections],
        commands: [],
      }),
      Layer.succeed(Models, models),
    ),
  )
  const send = async (key: string, text: string) =>
    await runtime.runPromise(gate("reply", { key, space: SpaceId.make("home"), text, context: "" }))
  try {
    const claim = "The install task is running now; it was held for the mini."
    const sent = [
      await send("reply:s", claim),
      await send("reply:s", claim),
      await send("reply:s", claim),
    ]
    expect(sent.map((v) => v.pass)).toEqual([false, false, true])
    expect(sent[1]?.reasons).toContain(LAST)
    const bare = [
      await send("reply:b", "It's done."),
      await send("reply:b", "It's done."),
      await send("reply:b", "It's done."),
    ]
    expect(bare.map((v) => v.pass)).toEqual([false, false, true])
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Dec 19: a reply that sent the user to look up a store's aisle in its app, after one web search,
// went (further 0.82, bar 0.93), and so did the narrow rule it then announced. A reply is asked
// whether it hands them a lookup my tools could do (legwork) and whether a rule it announces is
// narrower than its mistake (patch); a lesson, whether a rule already held covers it (covered),
// read with the user's rules.
test("a reply is asked legwork and patch; a lesson, covered, with the user's rules", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-"))
  const asked: { item: string; names: string[] }[] = []
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    complete: none,
    completeOn: none,
    image: none,
    embed: none,
    decide: (input: Input, questions: Readonly<Record<string, Question>>) => {
      asked.push({ item: input.item, names: Object.keys(questions) })
      return Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "legwork" || n === "covered" ? 0.99 : 0
            return [n, { choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } }]
          }),
        ),
        ms: 0,
        cost: 0,
      })
    },
  }
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Brain.layer({
        path: path.join(dir, "brain.db"),
        events: [...gateConfig.events],
        projections: [settings, ...gateConfig.projections],
        commands: [],
      }),
      Layer.succeed(Models, models),
    ),
  )
  const rules = "The user's rules and preferences:\n- Do the legwork myself."
  try {
    const reply = await runtime.runPromise(
      reading("reply", {
        text: "Couldn't find the aisle: set your store in its app and search there.",
        context: "What this turn looked up:\n· WebSearch",
        preferences: rules,
      }),
    )
    for (const name of ["legwork", "patch", "further"]) {
      expect(asked[0]?.names).toContain(name)
    }
    expect(reply.acted.map((c) => c.name)).toEqual(["legwork"])
    const lesson = await runtime.runPromise(
      reading("memory", {
        text: "Any store's aisle gets looked up in the browser before I answer.",
        context: "Memories already held:\n(none)",
        preferences: rules,
      }),
    )
    expect(asked[1]?.names).toContain("covered")
    expect(asked[1]?.item).toContain("Do the legwork myself.")
    expect(lesson.acted.map((c) => c.name)).toEqual(["covered"])
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
