import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { EventId } from "./ids.ts"
import { messageLinks, PostMessage } from "./messages.ts"

const db = new Database(":memory:")
db.exec(`
  CREATE TABLE spaces (id TEXT PRIMARY KEY);
  CREATE TABLE events (seq INTEGER PRIMARY KEY);
  CREATE TABLE messages (seq INTEGER PRIMARY KEY, space TEXT, text TEXT);
  CREATE TABLE message_unsends (seq INTEGER PRIMARY KEY);
  INSERT INTO spaces VALUES ('home'), ('away');
  INSERT INTO events VALUES (10);
  INSERT INTO messages VALUES (1, 'home', '🌿 abc abc'), (2, 'away', 'far'), (3, 'home', 'gone');
  INSERT INTO message_unsends VALUES (3);
`)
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
  db.exec(messageLinks.create)
  for (const handler of messageLinks.on) {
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
