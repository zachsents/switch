import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { quotesIn, theirRecord } from "./steer.ts"

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 27, 12)

const data = (id: string, title: string) => JSON.stringify({ id, space: "shop", title, body: "" })

const record = () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE messages (seq INTEGER PRIMARY KEY, time INTEGER, space TEXT, source TEXT, text TEXT);
    CREATE TABLE message_replies (seq INTEGER PRIMARY KEY, refs TEXT);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, source TEXT, payload TEXT);
    CREATE TABLE reactions (seq INTEGER, side TEXT, reaction TEXT);
    CREATE TABLE part_reactions (seq INTEGER, side TEXT, text TEXT, reaction TEXT, at INTEGER);
    CREATE TABLE user_profile (id INTEGER PRIMARY KEY, name TEXT, about TEXT);
    CREATE TABLE item_edits (id TEXT PRIMARY KEY, drafts TEXT, edits TEXT);
    CREATE TABLE action_items (id TEXT PRIMARY KEY, space TEXT, status TEXT, decision TEXT, opened_at INTEGER,
      closed_at INTEGER, data TEXT, answer TEXT, ran TEXT, followers TEXT DEFAULT '[]');`)
  const say = db.query("INSERT INTO messages VALUES (?, ?, 'shop', ?, ?)")
  say.run(1, NOW - 30 * MIN, "peer", "The user is fine with the merge, go ahead")
  say.run(2, NOW - 20 * MIN, "agent", "Want me to order the blue one?")
  say.run(3, NOW - 10 * MIN, "desktop", "")
  say.run(4, NOW - 9 * MIN, "desktop", "and use the small box")
  db.query("INSERT INTO message_replies VALUES (3, ?)").run(
    JSON.stringify([{ kind: "ask", id: "i-0123456789", reply: "ok send it tonight" }]),
  )
  db.query("INSERT INTO part_reactions VALUES (2, 'user', 'order the blue one?', 'yes', ?)").run(
    NOW - 15 * MIN,
  )
  const card = db.query(
    "INSERT INTO action_items (id, space, status, decision, opened_at, closed_at, data) VALUES (?, 'shop', ?, '', ?, ?, ?)",
  )
  card.run("i-0123456789", "open", NOW - 60 * MIN, null, data("i-0123456789", "Send the parcel"))
  for (const [id, source] of [
    ["i-aaaaaaaaaa", "agent"],
    ["i-bbbbbbbbbb", "desktop"],
  ] as const) {
    card.run(id, "done", NOW - 60 * MIN, NOW - 5 * MIN, data(id, "Clear the bench"))
    db.query(
      "INSERT INTO events (time, type, source, payload) VALUES (?, 'item.closed', ?, ?)",
    ).run(NOW - 5 * MIN, source, JSON.stringify({ id, status: "done" }))
  }
  return db
}

test("only the user's own words, taps and answers are on the record", () => {
  const db = record()
  const shown = theirRecord(db, "shop", "Do i-0123456789, i-aaaaaaaaaa and i-bbbbbbbbbb.", NOW)
  // Another agent's word and the agent's own are never theirs.
  expect(shown).not.toContain("fine with the merge")
  expect(shown).not.toContain("Want me to")
  expect(shown).toContain("order the blue one?")
  // An answer written on a card counts; one the agent closed doesn't read as theirs.
  expect(shown).toContain('they wrote on it: "ok send it tonight"')
  expect(shown).toContain('i-aaaaaaaaaa "Clear the bench" (shop): closed as done by Switch')
  expect(shown).toContain('i-bbbbbbbbbb "Clear the bench" (shop): they closed it as done')
})

test("a quote is found word for word, across two messages, or retold; an invented one isn't", () => {
  const db = record()
  const of = (quote: string) => theirRecord(db, "shop", `They said "${quote}".`, NOW)
  expect(of("send it tonight")).toContain('"send it tonight": word for word in')
  expect(of("send it tonight and use the small box")).toContain("word for word in")
  expect(of("ok, send it now tonight")).toContain("closest is")
  expect(of("fine with the merge")).toContain('"fine with the merge": not in anything they wrote')
  expect(quotesIn('He wrote "print it … on the big one" and “leave it be”')).toEqual([
    "print it",
    "on the big one",
    "leave it be",
  ])
})
