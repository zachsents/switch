// Dec 3, 18:29-18:35: a task booking a same-day courier the user had approved on two cards
// (up to $49.18, then $45.68), steered to confirm once the fare refreshed under that ceiling, was
// refused six times by the outbound check, "It disagrees with the newest plan", naming no plan; a
// bypass of it was never honoured, and the user had to tap a third card. The check read the space's
// last messages, about other work, and never the task's own brief and steers. Rebuilt here as the
// record had it, names aside.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { gate, gateConfig } from "@switch/autonomy"
import {
  Brain,
  bypassConfig,
  messageReplies,
  messages,
  messageSenders,
  partReactions,
  reactions,
  SpaceId,
} from "@switch/brain"
import type { Projection } from "@switch/brain"
import { ModelError, Models } from "@switch/models"
import type { Input, ModelsShape, Question } from "@switch/models"

import { outboundContext } from "./asks.ts"

const SHOP = SpaceId.make("shop")
const TASK = "task-courier"
const MIN = 60_000
const NOW = 1_796_351_712_000

const record = () => {
  const db = new Database(":memory:")
  for (const p of [messages, messageSenders, messageReplies, reactions, partReactions]) {
    db.run(p.create)
  }
  db.run(`CREATE TABLE action_items (id TEXT PRIMARY KEY, space TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', decision TEXT NOT NULL, opened_at INTEGER NOT NULL,
    closed_at INTEGER, data TEXT NOT NULL, answer TEXT, ran TEXT, followers TEXT NOT NULL DEFAULT '[]')`)
  db.run(
    "CREATE TABLE item_edits (id TEXT PRIMARY KEY, drafts TEXT NOT NULL, edits TEXT NOT NULL DEFAULT '{}')",
  )
  db.run(`CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL,
    cwd TEXT NOT NULL, model TEXT NOT NULL, permissions TEXT NOT NULL, host TEXT, session TEXT,
    status TEXT NOT NULL DEFAULT 'idle', turn TEXT, result TEXT NOT NULL DEFAULT '', reset_at INTEGER,
    context INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0,
    ended_at INTEGER NOT NULL DEFAULT 0)`)
  db.run(
    "CREATE TABLE thread_items (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, body TEXT NOT NULL)",
  )
  db.run(
    "CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, parent TEXT, opened INTEGER NOT NULL, home TEXT)",
  )
  db.run(
    "CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER NOT NULL, type TEXT, payload TEXT)",
  )
  db.run(
    `INSERT INTO threads (thread, parent, title, cwd, model, permissions, turn) VALUES ('${TASK}', 'space:shop', 'Brick stamp', '/', 'm', 'p', 't1')`,
  )

  // The space's last messages: other work, and the user's word on another part of this order.
  const post = db.query(
    "INSERT INTO messages (seq, time, space, source, text) VALUES (?, ?, 'shop', ?, ?)",
  )
  post.run(
    10,
    NOW - 20 * MIN,
    "agent",
    "router v2 is drawn and simulated: 40 tubes instead of 440, about $1,850.",
  )
  post.run(
    11,
    NOW - 16 * MIN,
    "desktop",
    "for the elbow, do you need the exact nipple measured before you CAD it?",
  )
  post.run(
    12,
    NOW - 15 * MIN,
    "agent",
    'the brass barb drops to 3/16", $6.47 at the store, aisle 26.',
  )
  post.run(
    13,
    NOW - 6 * MIN,
    "desktop",
    "rebuild the elbow in CAD from the two scans, and validate it against the scan",
  )
  post.run(14, NOW - 3 * MIN, "desktop", "print out the stamp's labels on slots 1 and 2")

  // The task's brief and the steers it was given.
  const said = db.query("INSERT INTO thread_items (seq, thread, turn, body) VALUES (?, ?, 't1', ?)")
  const at = db.query("INSERT INTO events (seq, time) VALUES (?, ?)")
  const told = (seq: number, minutes: number, kind: string, text: string) => {
    said.run(seq, TASK, JSON.stringify({ kind, text }))
    at.run(seq, NOW - minutes * MIN)
  }
  told(
    1,
    90,
    "user",
    "Print the brick stamp in gray PLA, then stage a regular courier to the customer by 7 PM.",
  )
  told(
    20,
    8,
    "steer",
    "The user approved the courier card but the booking failed; nothing is booked. Book it now yourself: his approval stands, at most $49.18 with the $8 tip.",
  )
  told(
    30,
    1,
    "steer",
    "The user approved the $45.68 courier card, but the fare expired and refreshed to $38.35 + $7.50 tip = $45.85, still under his first approval's $49.18 ceiling: confirm in the open tab now. If it goes over $49.18, stop and card it.",
  )

  // The two cards he approved, each with what its Approve ran.
  const card = db.query(
    "INSERT INTO action_items (id, space, status, decision, opened_at, closed_at, data, answer) VALUES (?, 'shop', 'answered', 'd', ?, ?, ?, ?)",
  )
  const approve = (id: string, minutes: number, title: string, body: string, max: number) => {
    card.run(
      id,
      NOW - (minutes + 5) * MIN,
      NOW - minutes * MIN,
      JSON.stringify({
        id,
        space: "shop",
        title,
        body,
        decision: "d",
        kind: "approval",
        send: { app: "courier", tool: "confirm", args: { delivery: "stamp", max_total: max } },
      }),
      JSON.stringify({ id, approved: true }),
    )
  }
  approve(
    "i-first",
    9,
    "Box the stamp, book courier",
    "Approve books the courier: $41.18 + $8 tip = $49.18, drop-off about 7:00 PM if booked now.",
    54.1,
  )
  approve(
    "i-again",
    2,
    "Book the courier again ($45.68)",
    "Uber's page timed out at the last step, so nothing got booked. It's cheaper now: $38.18 + $7.50 tip = $45.68.",
    50.25,
  )
  return db
}

const CALL = `courier confirm\n${JSON.stringify({ delivery: "stamp", max_total: 48.68, again: true }, null, 1)}`

test("a task's send is read against its own brief, steers and what the cards it was approved on ran", () => {
  const shown = outboundContext(record(), SHOP, TASK, NOW)
  // The steer that set the ceiling, newest last, with when.
  expect(shown).toContain("1 min ago: The user approved the $45.68 courier card")
  expect(shown.indexOf("$49.18 ceiling")).toBeGreaterThan(shown.indexOf("Book it now yourself"))
  expect(shown).toContain("Print the brick stamp in gray PLA")
  // What each Approve ran: its ceiling, not only the card's words.
  expect(shown).toContain('Its Approve ran: courier confirm {"delivery":"stamp","max_total":50.25}')
  // The space's conversation, said to hold other work.
  expect(shown).toContain("(other work may be in it)")
  expect(shown).toContain("(3 min ago): print out the stamp's labels")
  // The space's own conversation, not a task's, has no brief.
  expect(outboundContext(record(), SHOP, "space:shop", NOW)).not.toContain("The work sending it")
})

// Dec 27: "you do this please", typed on a card, was read with no word of the card it was on.
test("the user's words are read with the card they're on, and their no with its words", () => {
  const db = record()
  db.run(
    `INSERT INTO messages (seq, time, space, source, text, item) VALUES (15, ${NOW - 2 * MIN}, 'shop', 'desktop', 'you do this please', 'i-again')`,
  )
  db.run(`INSERT INTO events (seq, time) VALUES (40, ${NOW - MIN})`)
  db.run(
    "INSERT INTO part_reactions (seq, side, text, reaction, at) VALUES (12, 'user', 'aisle 26', 'no', 40)",
  )
  const shown = outboundContext(db, SHOP, "space:shop", NOW)
  expect(shown).toContain(
    'User (2 min ago), replying on card i-again "Book the courier again ($45.68)" (it asked: "Uber\'s page timed out',
  )
  // One on no card names none.
  expect(shown).toContain("User (3 min ago): print out the stamp's labels")
  expect(shown).toContain(`in shop: no on these words of Switch's message: "aisle 26"`)
})

const none = () => Effect.fail(new ModelError({ reason: "not asked here" }))

/**
 * The gate's models as they read it that night (plan at 1 on the decision model), with the second
 * look and a bypass's judge answering as given.
 */
const check = async (look: unknown, judged: unknown) => {
  const dir = mkdtempSync(path.join(tmpdir(), "outbound-plan-"))
  const asked: string[] = []
  const models: ModelsShape = {
    routed: () => Effect.die("not asked here"),
    keyed: Effect.succeed(false),
    completeOn: none,
    image: none,
    embed: none,
    complete: (_role, system, prompt) => {
      asked.push(prompt)
      const answer = system.startsWith("You judge a bypass") ? judged : look
      return Effect.succeed({ text: JSON.stringify(answer), ms: 0, cost: 0 })
    },
    decide: (_input: Input, questions: Readonly<Record<string, Question>>) =>
      Effect.succeed({
        answers: Object.fromEntries(
          Object.keys(questions).map((n) => {
            const yes = n === "plan" ? 1 : 0
            return [n, { choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } }]
          }),
        ),
        ms: 0,
        cost: 0,
      }),
  }
  const settings: Projection = {
    name: "settings",
    version: 1,
    tables: ["settings"],
    create: "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    on: [],
    snapshot: () => null,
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
  const context = outboundContext(record(), SHOP, TASK, NOW)
  const send = async (bypass?: string) =>
    await runtime.runPromise(
      gate("outbound", {
        key: "outbound:courier:confirm:shop",
        space: SHOP,
        text: CALL,
        context,
        ...(bypass !== undefined && { bypass }),
        work: TASK,
      }),
    )
  try {
    return {
      first: await send(),
      bypassed: await send(
        "He approved this courier twice; the fare only refreshed within his $49.18 ceiling.",
      ),
      asked,
    }
  } finally {
    await runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}

test("the plan check names the plan and what disagrees, and a bypass its judge lets by sends it", async () => {
  const { first, bypassed, asked } = await check(
    {
      conflict: {
        plan: "$38.18 + $7.50 tip = $45.68",
        from: "the card approved 2 min ago",
        item: '"max_total": 48.68',
        fix: "Book at the approved $45.68.",
      },
    },
    { contradicted: 0.05, misread: 0.9 },
  )
  // Refused, saying which plan and which words.
  expect(first.pass).toBe(false)
  expect(first.reasons.join(" ")).toContain(
    'It disagrees with the newest plan, "$38.18 + $7.50 tip = $45.68" (the card approved 2 min ago): it sends ""max_total": 48.68".',
  )
  // The second look read the steer that set the ceiling.
  expect(asked[0]).toContain("$49.18 ceiling")
  // Its bypass goes as sent: judged, not sent back, not held as a card for him.
  expect(bypassed.pass).toBe(true)
  expect(bypassed.bypassed).toBe(true)
  expect(bypassed.held).toBe(false)
  expect(asked.at(-1)).toContain("He approved this courier twice")
  expect(asked.at(-1)).toContain("What the check read it against")
})

test("a bypass its judge finds contradicted still goes back", async () => {
  const { bypassed } = await check(
    {
      conflict: {
        plan: "at most $49.18 with the $8 tip",
        from: "the steer 8 min ago",
        item: '"max_total": 48.68',
        fix: "?",
      },
    },
    { contradicted: 0.9, misread: 0.9 },
  )
  expect(bypassed.pass).toBe(false)
  expect(bypassed.held).toBe(false)
})
