import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { EventId } from "./ids.ts"
import { messageLinks, postAt, PostMessage } from "./messages.ts"

const db = new Database(":memory:")
db.exec(`
  CREATE TABLE spaces (id TEXT PRIMARY KEY);
  CREATE TABLE events (seq INTEGER PRIMARY KEY,type TEXT,payload TEXT);
  CREATE TABLE removals (seq INTEGER,space TEXT);
  CREATE TABLE messages (seq INTEGER PRIMARY KEY, space TEXT, text TEXT);
  CREATE TABLE message_unsends (seq INTEGER PRIMARY KEY);
  INSERT INTO spaces VALUES ('home'), ('away');
  INSERT INTO events VALUES (10,'tick','{}');
  INSERT INTO messages VALUES (1, 'home', '🌿 abc abc'), (2, 'away', 'far'), (3, 'home', 'gone');
  INSERT INTO message_unsends VALUES (3);
`)
db.exec(messageLinks.create)
const post = (...replyTo: unknown[]) =>
  PostMessage.handle(db, { space: "home", text: "🌿 test", replyTo })
const quote = { kind: "quote", seq: 1, text: "abc", at: 2 }
const parent = { kind: "message", seq: 1, text: "", parent: true }

test("a thread and two quotes in order round trip through the backlink projection", () => {
  const result = post(parent, { ...quote, start: 7 }, { ...quote, seq: 2, text: "far", at: 4 })
  if ("reject" in result) {
    throw new Error(result.reject)
  }
  const payload = result.events[0]?.payload
  expect(payload).toMatchObject({
    replyTo: [
      { ...parent, text: "🌿 abc abc", revision: 10, sourceSpace: "home" },
      { ...quote, start: 7, end: 10, revision: 10, sourceSpace: "home" },
      { seq: 2, text: "far", at: 4, start: 0, end: 3, sourceSpace: "away" },
    ],
  })
  for (const handler of messageLinks.on.filter((h) => h.type === "message.posted")) {
    const event = {
      seq: 11,
      id: EventId.make("post-test"),
      time: 0,
      source: "desktop",
      type: "message.posted",
      v: 1,
      payload,
    }
    handler.apply(db, event)
    handler.apply(db, event)
  }
  expect(db.query("SELECT * FROM message_links ORDER BY target").all()).toEqual([
    { target: 1, post: 11, parent: 1 },
    { target: 2, post: 11, parent: 0 },
  ])
})

test("invalid anchors never silently jump to a different passage", () => {
  for (const refs of [
    [quote],
    [{ ...quote, start: 3, at: 1 }],
    [{ ...quote, start: 3, end: 5 }],
    [{ ...quote, start: 7, revision: 11 }],
    [
      { ...quote, start: 7 },
      { ...quote, start: 3, at: 0 },
    ],
    [parent, parent],
    [{ ...parent, seq: 2 }],
    [{ ...parent, seq: 3 }],
  ]) {
    expect(post(...refs)).toHaveProperty("reject")
  }
  // Pre-anchor replies are still valid on older clients.
  expect(post({ kind: "quote", seq: 1, text: "abc" })).toHaveProperty("events")
})

test("Reader ranges use original UTF-16 and a pinned revision, even after identical edits", () => {
  const text = "🌿 **abc** abc"
  db.run("INSERT INTO messages VALUES (5,'home',?)", [text])
  db.run("INSERT INTO events VALUES (5,'message.posted',?)", [JSON.stringify({ text })])
  const ref = { ...quote, seq: 5, revision: 8, start: 11, end: 14 }
  expect(postAt(db, 5, 8)).toMatchObject({ text, revision: 8, currentRevision: 5, stale: false })
  for (const [start, end] of [
    [0, 2],
    [5, 8],
    [11, 14],
    [5, 14],
  ] as const) {
    const range = { ...ref, start, end, text: text.slice(start, end) }
    expect(post(range)).toMatchObject({
      events: [{ payload: { replyTo: [{ ...range, sourceSpace: "home" }] } }],
    })
  }
  db.run("INSERT INTO events VALUES (12,'message.edited',?)", [JSON.stringify({ seq: 5, text })])
  db.run("INSERT INTO post_changes VALUES (5,12)")
  expect(post(ref)).toEqual({ reject: "Stale source revision" })
  db.run("INSERT INTO events VALUES (13,'message.revised',?)", [
    JSON.stringify({ seq: 5, text: "changed" }),
  ])
  db.run("INSERT INTO post_changes VALUES (5,13)")
  db.run("UPDATE messages SET text='changed' WHERE seq=5")
  expect(postAt(db, 5, 8)).toMatchObject({ text, revision: 8, currentRevision: 13, stale: true })
  expect(postAt(db, 5)).toMatchObject({ text: "changed", stale: false })
  expect(postAt(db, 5, 14)).toBeNull()
  db.run("INSERT INTO removals VALUES (5,'home')")
  expect(postAt(db, 5, 8)).toBeNull()
})
