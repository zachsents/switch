// The user's reaction that answers the agent (a yes, a no, a question, a "not that", a pick of some
// of its words or one of its files) starts a turn in its space; a like or a love on its message is
// an acknowledgement, and starts none.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { EventId, HOME, MessageReacted } from "@switch/brain"
import type { StoredEvent } from "@switch/brain"

import { reactionTurn } from "./chat.ts"

const db = new Database(":memory:")
db.run(
  "CREATE TABLE messages (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, source TEXT NOT NULL, text TEXT NOT NULL, attachments TEXT)",
)
db.run("CREATE TABLE message_replies (seq INTEGER PRIMARY KEY, refs TEXT NOT NULL)")
const OPTIONS =
  "Two ways home:\n~$656 with the 9:30a out that lands 9:15p same day ($382)\n~$540 overnight"
db.run("INSERT INTO messages VALUES (10, 'home', 'agent', ?, NULL)", [OPTIONS])
db.run("INSERT INTO messages VALUES (11, 'home', 'user', 'book it', NULL)")
const file = (name: string) => ({ blob: "a".repeat(64), name, type: "image/png", size: 1 })
db.run("INSERT INTO messages VALUES (12, 'home', 'agent', 'Two looks', ?)", [
  JSON.stringify([file("a.png"), file("b.png")]),
])

let n = 0
const reacted = (payload: Record<string, unknown>, source = "desktop"): StoredEvent => {
  n += 1
  return {
    seq: 100 + n,
    id: EventId.make(`r${String(n)}`),
    time: 0,
    type: MessageReacted.type,
    v: 1,
    source,
    payload: { space: "home", ...payload },
  }
}

test("a yes on words of the agent's message starts a turn that says what was picked", () => {
  const turn = reactionTurn(
    db,
    reacted({
      seq: 10,
      reaction: "yes",
      quote: { text: "~$656 with the 9:30a out that lands 9:15p same day ($382)" },
    }),
  )
  expect(turn?.space).toBe(HOME)
  expect(turn?.text).toContain("reacted yes to your message 10")
  expect(turn?.text).toContain("Two ways home")
  expect(turn?.text).toContain('On these words of it alone: "~$656 with the 9:30a out')
  expect(turn?.text).toContain("their yes to those words: do what they propose")
})

test("yes, no, question and dislike on the agent's whole message each start a turn", () => {
  for (const reaction of ["yes", "no", "question", "dislike"]) {
    expect(reactionTurn(db, reacted({ seq: 10, reaction }))?.text).toContain(
      `reacted ${reaction} to your message 10`,
    )
  }
})

test("any reaction on words or a file of the agent's message is a pick", () => {
  expect(
    reactionTurn(db, reacted({ seq: 10, reaction: "love", quote: { text: "~$540 overnight" } })),
  ).not.toBeNull()
  expect(reactionTurn(db, reacted({ seq: 12, reaction: "like", file: 1 }))?.text).toContain(
    'On its file 1 "b.png"',
  )
})

test("a like or a love on the agent's whole message is an acknowledgement: no turn", () => {
  for (const reaction of ["like", "love", "laugh", "🔥"]) {
    expect(reactionTurn(db, reacted({ seq: 10, reaction }))).toBeNull()
  }
})

test("the agent's own reactions and a take-back start none", () => {
  expect(reactionTurn(db, reacted({ seq: 11, reaction: "like" }, "agent"))).toBeNull()
  expect(reactionTurn(db, reacted({ seq: 10, reaction: null }))).toBeNull()
})

test("a reaction on the user's own message still nudges it", () => {
  expect(reactionTurn(db, reacted({ seq: 11, reaction: "emphasize" }))?.text).toContain(
    "to their own message 11",
  )
})
