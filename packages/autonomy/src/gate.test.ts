// The long-reply question is asked only past three sentences (gate.ts `sentences`): Nov 26, the
// model sent back 11 replies of three or fewer though the question says never.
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

import { CAUSE, gate, gateConfig, LAST, lookedUp, reading, sentences, takenUp } from "./gate.ts"

test("sentences count what a reader counts", () => {
  expect(sentences("Yes. It's 0.5 mm, see [the page](https://a.b/c.d).")).toBe(2)
  expect(sentences("Two things:\n\n- **One:** a.\n- **Two:** b.\n\nDone?")).toBe(4)
  expect(
    sentences(
      "The knob rig is designed: [Manus test rig](https://x.y/p). 29 knobs, one per tendon. You may need 29 M3x20 screws.",
    ),
  ).toBe(3)
  expect(sentences("")).toBe(0)
})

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

// Dec 1: at 2:19 the agent told the user a printer's pause went unnoticed for 6 minutes, with a
// card for that pause and nothing against the next one; at 2:20, asked why, it named the missing
// watch and set it. Each turn as recorded (cut short), read as the reply check reads it, with the
// scores Luna gave each on the cause question (gate.ts `CAUSE`), names aside.
const told = (call: string, input: unknown, output: string) => [
  { kind: "tool", id: call, name: "mcp__apps__call_tool", input },
  { kind: "result", id: call, output, error: false },
]

const PAUSE_TURN = [
  { kind: "user", text: "do you know what im about to say?" },
  ...told(
    "c1",
    {
      name: "autonomy_action_item",
      arguments: {
        space: "shop",
        kind: "task",
        title: "Delta: clear AMS B2 feed, then resume the elbow",
        body: "Delta paused at 2:12 AM at layer 0: AMS B slot 2 (PAHT-CF) assist motor stalled, can't feed into the extruder (07018006). Untangle or free the B2 spool, then hit resume on Delta.",
      },
    },
    '{"opened":true,"id":"i-8c926187ac"}',
  ),
]
const PAUSE_SAID =
  "Yeah. Delta paused at 2:12, still at layer 0, and nobody told you for 6 minutes. I read its error codes: the AMS B2 assist motor stalled, so the PAHT-CF can't feed into the extruder. That needs your hands. Free the B2 spool so it feeds clean through the tube, then hit resume. The card's in your queue and closes itself once it's printing again."

const WATCH_TURN = [
  { kind: "user", text: "why wasnt i notified immediately?" },
  ...told(
    "c2",
    {
      name: "brain_query",
      arguments: {
        from: "events",
        where: [{ field: "type", op: "in", value: ["printers.job_paused"] }],
      },
    },
    '{"events":[{"type":"printers.job_paused","time":1796121141000}]}',
  ),
  ...told(
    "c3",
    {
      name: "autonomy_expect",
      arguments: {
        space: "shop",
        what: "Standing printer watch, every printer. On any printers.job_paused or job_failed: restart a start-of-print hiccup once; anything needing hands gets one urgent card right away. Never stay silent on a pause.",
        when: {
          from: "events",
          where: [
            { field: "type", op: "in", value: ["printers.job_paused", "printers.job_failed"] },
          ],
        },
      },
    },
    '{"id":"x-2310381148"}',
  ),
]
const WATCH_SAID =
  "There was no standing watch on printer pauses. Alerts only came from whichever task owned the job, and the start task ended at 2:09 without setting one, so the 2:12 pause woke nothing. That's fixed now. There's one standing watch on every printer, and it wakes on any pause or failure. Anything that needs your hands gets an urgent card right away."

const LUNA: Record<string, number> = { [PAUSE_SAID]: 0.92, [WATCH_SAID]: 0.01 }

const turnDb = () => {
  const db = new Database(":memory:")
  db.run(
    "CREATE TABLE turn_spans (turn TEXT PRIMARY KEY, thread TEXT, first INTEGER, last INTEGER)",
  )
  db.run("CREATE TABLE thread_items (seq INTEGER PRIMARY KEY, thread TEXT, turn TEXT, body TEXT)")
  let seq = 0
  for (const [turn, items] of [
    ["pause", PAUSE_TURN],
    ["watch", WATCH_TURN],
  ] as const) {
    const first = seq + 1
    for (const body of items) {
      seq += 1
      db.query("INSERT INTO thread_items VALUES (?, 'space:shop', ?, ?)").run(
        seq,
        turn,
        JSON.stringify(body),
      )
    }
    db.query("INSERT INTO turn_spans VALUES (?, 'space:shop', ?, ?)").run(turn, first, seq)
  }
  return db
}

const settings: Projection = {
  name: "settings",
  version: 1,
  tables: ["settings"],
  create: "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
  on: [],
  snapshot: () => null,
}

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

/** The reply check's reading of `text`, with the cause question answered as Luna did. */
const read = async (text: string, context: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), "gate-"))
  let asked = ""
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    complete: none,
    completeOn: none,
    image: none,
    embed: none,
    decide: (input: Input, questions: Readonly<Record<string, Question>>) => {
      asked = `${input.item}\n${Object.values(questions)
        .map((q) => q.instructions)
        .join("\n")}`
      return Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "cause" ? (LUNA[text] ?? 0) : 0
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
        events: [],
        projections: [settings],
        commands: [],
      }),
      Layer.succeed(Models, models),
    ),
  )
  try {
    const r = await runtime.runPromise(reading("reply", { text, context }))
    return { acted: r.acted.map((c) => c.name), asked }
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a miss told with only its instance handled goes back; one with its cause fixed goes", async () => {
  const db = turnDb()
  const pause = `What this turn looked up:\n${lookedUp(db, "pause").join("\n")}`
  const watch = `What this turn looked up:\n${lookedUp(db, "watch").join("\n")}`
  // The check sees what each turn did: a card for the one pause; a watch on every pause.
  expect(pause).toContain("autonomy_action_item")
  expect(pause).not.toContain("autonomy_expect")
  expect(watch).toContain('autonomy_expect {"space":"shop","what":"Standing printer watch')

  const sent = await read(PAUSE_SAID, pause)
  expect(sent.acted).toEqual(["cause"])
  expect(sent.asked).toContain(CAUSE.ask)
  expect(sent.asked).toContain("autonomy_action_item")
  const fixed = await read(WATCH_SAID, watch)
  expect(fixed.acted).toEqual([])
})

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
