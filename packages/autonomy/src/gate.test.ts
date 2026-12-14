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

import { gate, gateConfig, LAST, takenUp } from "./gate.ts"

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
