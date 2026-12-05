// A message's words reach its turn whatever it replies to. Dec 4: the user replied on an ask card
// ("the whole point is the printer swaps its own nozzle"), their words in the reply, the
// message's own text empty. It was recorded while a task's report was starting the space's turn,
// and that turn's start dropped it unread; their !! on it then read it as an empty message.
import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { Brain, EventId, ItemId, MessageReacted, saidSql, ThreadId, wordsOf } from "@switch/brain"
import type { Incoming, ReplyRef, StoredEvent } from "@switch/brain"

import { agentConfig, Hosts, Sessions, ThreadOpened, waitingEvent } from "@switch/agent"
import type { Machine, Proc } from "@switch/agent"

import { reactionTurn, repliesLine, turnText } from "./chat.ts"
import { turnSpans } from "./view.ts"

const dir = mkdtempSync(path.join(tmpdir(), "reply-words-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const WORDS = "the whole point is the printer swaps its own nozzle"
const ASK = "Bracket: the right nozzle is still the 0.2"
const REFS: ReplyRef[] = [{ kind: "ask", id: ItemId.make("i-5a809c30be"), reply: WORDS }]

const db = new Database(":memory:")
db.run(
  "CREATE TABLE messages (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, attachments TEXT)",
)
db.run("CREATE TABLE message_replies (seq INTEGER PRIMARY KEY, refs TEXT NOT NULL)")
db.run("CREATE TABLE action_items (id TEXT PRIMARY KEY, data TEXT NOT NULL)")
db.run("INSERT INTO action_items VALUES ('i-5a809c30be', ?)", [JSON.stringify({ title: ASK })])
db.run("INSERT INTO messages VALUES (20, 'shop', 'desktop', '', NULL)")
db.run("INSERT INTO message_replies VALUES (20, ?)", [JSON.stringify(REFS)])
db.run("INSERT INTO messages VALUES (21, 'shop', 'desktop', 'and use the left one', NULL)")
db.run("INSERT INTO message_replies VALUES (21, ?)", [
  JSON.stringify([{ kind: "message", seq: 19, text: "two options", reply: "neither" }]),
])

test("a reply on an ask with no other words reaches its turn with them and the ask", () => {
  const said = turnText("", repliesLine(db, REFS, undefined), [WORDS])
  expect(said).toContain(WORDS)
  expect(said).toContain(ASK)
  expect(said).toContain("i-5a809c30be")
})

test("a message's words, read for the agent, are its replies and then its own words", () => {
  const said = db.query<{ text: string }, [number]>(
    `SELECT ${saidSql("m")} AS text FROM messages m WHERE seq = ?`,
  )
  expect(said.get(20)?.text).toBe(WORDS)
  expect(said.get(20)?.text).toBe(wordsOf("", REFS))
  expect(said.get(21)?.text).toBe("neither\n\nand use the left one")
})

test("a !! on a reply that's all in its card nudges it with its words", () => {
  const e: StoredEvent = {
    seq: 30,
    id: EventId.make("r30"),
    time: 0,
    type: MessageReacted.type,
    v: 1,
    source: "desktop",
    payload: { space: "shop", seq: 20, reaction: "emphasize" },
  }
  expect(reactionTurn(db, e)?.text).toContain(WORDS)
})

const SPACE = ThreadId.make("space:shop")

const incoming = (id: string, type: string, payload: unknown): Incoming => ({
  id: EventId.make(id),
  type,
  source: "agent",
  payload,
})

/** A Claude Code that never answers: what it's sent is kept in `sent`. */
const machine = (sent: string[]): Machine => ({
  id: "box",
  home: dir,
  provides: ["always-on"],
  env: {},
  spawn: () =>
    Effect.sync((): Proc => {
      const exited = Promise.withResolvers<number>()
      const out = new TransformStream<Uint8Array, Uint8Array>()
      const err = new TransformStream<Uint8Array, Uint8Array>()
      const outs = [out.writable.getWriter(), err.writable.getWriter()]
      return {
        pid: 1,
        write: (line) => {
          sent.push(line)
        },
        end: () => {},
        stdout: out.readable,
        stderr: err.readable,
        exited: exited.promise,
        kill: () => {
          for (const w of outs) {
            w.close().catch(() => null)
          }
          exited.resolve(137)
        },
      }
    }),
  writeFile: () => Effect.void,
  exists: () => Effect.succeed(false),
  realpath: () => Effect.succeed(dir),
  reap: Effect.succeed(0),
})

test("a reply recorded while a wake's turn starts still reaches that turn", async () => {
  const sent: string[] = []
  // The reply lands as the woken turn reads its delta, after it read what waits.
  const on: { arrive: () => Promise<void> } = { arrive: async () => {} }
  const brain = Brain.layer({
    path: path.join(dir, "race.db"),
    events: agentConfig.events,
    projections: [...agentConfig.projections, turnSpans],
    commands: agentConfig.commands,
  })
  const sessions = Sessions.layer({
    system: Effect.succeed(""),
    delegateUrl: () => "",
    cwd: dir,
    delta: () =>
      Effect.as(
        Effect.promise(async () => {
          await on.arrive()
        }),
        "",
      ),
  }).pipe(
    Layer.provideMerge(Layer.mergeAll(brain, Hosts.layer([{ id: "box", machine: machine(sent) }]))),
  )
  const runtime = ManagedRuntime.make(sessions)
  try {
    await runtime.runPromise(
      Effect.gen(function* racing() {
        const b = yield* Brain
        const s = yield* Sessions
        yield* Effect.orDie(
          b.ingest([
            incoming(`open:${SPACE}`, ThreadOpened.type, {
              thread: SPACE,
              parent: null,
              title: "Shop",
              cwd: dir,
              model: "heavy",
              permissions: { tools: [], mode: "dontAsk", delegate: false },
            }),
            waitingEvent("task:wake", {
              thread: SPACE,
              text: "",
              note: 'Task "Print the bracket" done: one question on the nozzle card.',
              from: "steer",
            }),
          ]),
        )
        const reply = turnText("", repliesLine(db, REFS, undefined), [WORDS])
        let once = true
        on.arrive = async () => {
          if (!once) {
            return
          }
          once = false
          await runtime.runPromise(
            Effect.orDie(
              b.ingest([
                waitingEvent("chat:20", { thread: SPACE, text: reply, note: "", from: "steer" }),
              ]),
            ),
          )
        }
        // The wake's kick starts the turn; the reply's kick, held behind it, comes after.
        yield* s.kick(SPACE)
        yield* s.kick(SPACE)
      }),
    )
  } finally {
    await runtime.dispose()
  }
  expect(sent.join("\n")).toContain("Print the bracket")
  expect(sent.join("\n")).toContain(WORDS)
})
