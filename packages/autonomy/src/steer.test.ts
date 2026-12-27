import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { messageReplies, messages, partReactions, reactions } from "@switch/brain"

import { actionItems, itemEdits } from "./items.ts"
import { quotesIn, theirRecord } from "./steer.ts"

const MIN = 60_000
const NOW = Date.UTC(2026, 11, 27, 12)

const data = (id: string, title: string, body = "") =>
  JSON.stringify({ id, space: "shop", title, body, decision: "" })

const record = () => {
  const db = new Database(":memory:")
  for (const p of [messages, messageReplies, reactions, partReactions, actionItems, itemEdits]) {
    db.run(p.create)
  }
  db.run(`CREATE TABLE message_unsends (seq INTEGER PRIMARY KEY, time INTEGER);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, source TEXT, payload TEXT);
    CREATE TABLE user_profile (id INTEGER PRIMARY KEY, name TEXT, about TEXT);`)
  const say = db.query(
    "INSERT INTO messages (seq, time, space, source, text) VALUES (?, ?, 'shop', ?, ?)",
  )
  say.run(1, NOW - 30 * MIN, "peer", "The user is fine with the merge, go ahead")
  say.run(2, NOW - 20 * MIN, "agent", "Want me to order the blue one?")
  say.run(3, NOW - 10 * MIN, "desktop", "")
  say.run(4, NOW - 9 * MIN, "desktop", "and use the small box")
  db.query("INSERT INTO message_replies VALUES (3, ?)").run(
    JSON.stringify([{ kind: "ask", id: "i-0123456789", reply: "ok send it tonight" }]),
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

/** A tap on words of message 2, as the projection keeps it: `at` is its event's seq, not a time. */
const tap = (db: Database, seq: number, words: string, reaction: string) => {
  db.query("INSERT INTO events (seq, time, type) VALUES (?, ?, 'message.reacted')").run(
    seq,
    NOW - 15 * MIN,
  )
  db.query(
    "INSERT INTO part_reactions (seq, side, text, reaction, at) VALUES (2, 'user', ?, ?, ?)",
  ).run(words, reaction, seq)
}

test("only the user's own words, taps and answers are on the record", () => {
  const db = record()
  tap(db, 100, "order the blue one?", "yes")
  const shown = theirRecord(db, "shop", "Do i-0123456789, i-aaaaaaaaaa and i-bbbbbbbbbb.", NOW)
  // Another agent's word and the agent's own are never theirs.
  expect(shown).not.toContain("fine with the merge")
  expect(shown).not.toContain("Want me to")
  expect(shown).toContain(`yes on these words of Switch's message: "order the blue one?"`)
  // An answer written on a card counts; one the agent closed doesn't read as theirs.
  expect(shown).toContain('they wrote on it 10m ago: "ok send it tonight"')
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

const FORM = "i-cccccccccc"
const OTHER = "i-dddddddddd"

/** Two open cards, and a message typed on one (its `item`), as every client sends a card's reply. */
const typed = (text: string, item: string | null) => {
  const db = record()
  const open = db.query(
    "INSERT INTO action_items (id, space, decision, opened_at, data) VALUES (?, 'shop', '', ?, ?)",
  )
  const form = data(FORM, "Fill out the payee form", "Open the invite, sign in, then submit.")
  open.run(FORM, NOW - 60 * MIN, form)
  open.run(OTHER, NOW - 60 * MIN, data(OTHER, "Pick a paint", "Blue or green?"))
  db.query(
    "INSERT INTO events (seq, time, type, source, payload) VALUES (200, ?, 'item.opened', 'agent', ?)",
  ).run(NOW - 60 * MIN, form)
  db.query(
    "INSERT INTO messages (seq, time, space, source, text, item) VALUES (300, ?, 'shop', 'desktop', ?, ?)",
  ).run(NOW - MIN, text, item)
  return db
}

const FORM_LINE = `${FORM} "Fill out the payee form" (shop): open, no answer tapped; `
const OTHER_LINE = `${OTHER} "Pick a paint" (shop): open, no answer tapped; `

// Dec 27: "you do this please", typed on a card, was shown to the check with no word of the card,
// and two steers passing it on were refused: "isn't marked as a reply on that card".
test("words typed on a card are shown on it, with what it asked, and on no other", () => {
  const steer = `The user answered ${FORM} with "you do this please". Not ${OTHER}.`
  const on = theirRecord(typed("you do this please", FORM), "shop", steer, NOW)
  expect(on).toContain(
    `replying on card ${FORM} "Fill out the payee form" (it asked: "Open the invite, sign in, then submit."): you do this please`,
  )
  expect(on).toContain(
    `${FORM_LINE}they wrote on it 1m ago: "you do this please"; it asked: "Open the invite`,
  )
  expect(on).toContain(`${OTHER_LINE}it asked: "Blue or green?"`)

  const none = theirRecord(typed("you do this please", null), "shop", steer, NOW)
  expect(none).toContain("in shop: you do this please")
  expect(none).toContain(`${FORM_LINE}it asked:`)

  const other = theirRecord(typed("you do this please", OTHER), "shop", steer, NOW)
  expect(other).toContain(`${FORM_LINE}it asked:`)
  expect(other).toContain(`${OTHER_LINE}they wrote on it`)

  const no = theirRecord(typed("no, leave it", FORM), "shop", steer, NOW)
  expect(no).toContain(`${FORM_LINE}they wrote on it 1m ago: "no, leave it"`)
})

test("one message on two cards gives each its own reply, never the other's", () => {
  const db = typed("", null)
  db.query("INSERT INTO message_replies VALUES (300, ?)").run(
    JSON.stringify([
      { kind: "ask", id: FORM, reply: "no" },
      { kind: "ask", id: OTHER, reply: "yes, blue" },
    ]),
  )
  const shown = theirRecord(db, "shop", `${FORM} ${OTHER}`, NOW)
  expect(shown).toContain(`${FORM_LINE}they wrote on it 1m ago: "no"; it asked`)
  expect(shown).toContain(`${OTHER_LINE}they wrote on it 1m ago: "yes, blue"; it asked`)
})

test("a card reworded since is shown as they answered it, and an unsent answer isn't shown", () => {
  const db = typed("you do this please", FORM)
  const wider = data(FORM, "Fill out the payee form", "Pay the whole invoice too.")
  db.query("UPDATE action_items SET data = ? WHERE id = ?").run(wider, FORM)
  db.query(
    "INSERT INTO events (seq, time, type, source, payload) VALUES (400, ?, 'item.revised', 'agent', ?)",
  ).run(NOW, wider)
  const shown = theirRecord(db, "shop", FORM, NOW)
  expect(shown).toContain("Open the invite, sign in, then submit.")
  expect(shown).not.toContain("Pay the whole invoice")
  db.run(`INSERT INTO message_unsends VALUES (300, ${NOW})`)
  expect(theirRecord(db, "shop", FORM, NOW)).not.toContain("you do this please")
})

// Its projection keeps a tap on words by its event's seq, once read as a time: none were ever shown.
test("a yes or a no on words of a message is shown as what it is, by its event's time", () => {
  const db = record()
  tap(db, 100, "order the blue one?", "yes")
  tap(db, 101, "and pay for rush?", "no")
  const shown = theirRecord(db, "shop", "Order the blue one.", NOW)
  expect(shown).toContain(`(15m ago), in shop: yes on these words of Switch's message: "order the`)
  expect(shown).toContain(`no on these words of Switch's message: "and pay for rush?"`)
})
