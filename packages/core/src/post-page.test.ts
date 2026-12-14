import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { EventId, messageLinks, messageReplies, PostMessage } from "@switch/brain"
import { clientView } from "./view.ts"

test("Reader post page round trips exact refs and flags old links across identical edits", () => {
  const db = new Database(":memory:")
  db.exec(`
 CREATE TABLE spaces (id TEXT PRIMARY KEY);
 CREATE TABLE events (seq INTEGER PRIMARY KEY,type TEXT,payload TEXT);
 CREATE TABLE removals (seq INTEGER,space TEXT);
 CREATE TABLE messages (seq INTEGER PRIMARY KEY,space TEXT,text TEXT);
 CREATE TABLE message_unsends (seq INTEGER PRIMARY KEY);
 INSERT INTO spaces VALUES ('home');
 ${messageLinks.create}
 ${messageReplies.create}
 `)
  const emit = (seq: number, type: string, payload: unknown) => {
    db.run("INSERT INTO events VALUES (?,?,?)", [seq, type, JSON.stringify(payload)])
    for (const projection of [messageLinks, messageReplies]) {
      for (const handler of projection.on) {
        if (handler.type === type) {
          handler.apply(db, {
            seq,
            id: EventId.make(String(seq)),
            time: 0,
            source: "desktop",
            type,
            v: 1,
            payload,
          })
        }
      }
    }
  }
  const text = "🌿 **abc** abc"
  db.run("INSERT INTO messages VALUES (2,'home',?)", [text])
  emit(2, "message.posted", { space: "home", text })
  emit(9, "message.edited", { seq: 2, text, was: text })
  emit(10, "tick", {})
  const page = (args: unknown) => clientView.pages.post?.run(db, args)
  const pinned = { seq: 2, revision: 10 }
  const source = { ...pinned, text, sourceSpace: "home", currentRevision: 9, stale: false }
  expect(page({ seq: 2 })).toEqual({ ...source, backlinks: [] })
  expect(page({ seq: "2" })).toBeNull()
  const refs = (
    [
      [5, 8],
      [11, 14],
      [5, 14],
      [0, 2],
      [11, 14],
    ] as const
  ).map(([start, end], i) => ({
    ...pinned,
    kind: "quote",
    sourceSpace: "home",
    start,
    end,
    text: text.slice(start, end),
    ...(i === 4 ? { at: 2 } : { parent: true }),
  }))
  const post = (ref: unknown) =>
    PostMessage.handle(db, { space: "home", text: "🌿", replyTo: [ref] })
  for (const [i, ref] of refs.entries()) {
    const result = post(ref)
    if ("reject" in result) {
      throw new Error(result.reject)
    }
    const payload = result.events[0]?.payload
    expect(payload).toMatchObject({ replyTo: [ref] })
    db.run("INSERT INTO messages VALUES (?,'home','🌿')", [11 + i])
    emit(11 + i, "message.posted", payload)
  }
  const backlinks = refs.map((ref, i) => ({
    target: 2,
    seq: 11 + i,
    space: "home",
    parent: i === 4 ? 0 : 1,
    passage: ref.text,
    start: ref.start,
    end: ref.end,
    revision: 10,
    stale: false,
  }))
  expect(page(pinned)).toEqual({ ...source, backlinks })
  emit(16, "message.edited", { seq: 2, text, was: text })
  expect(post(refs[1])).toEqual({ reject: "Stale source revision" })
  expect(page(pinned)).toEqual({
    ...source,
    currentRevision: 16,
    stale: true,
    backlinks: backlinks.map((b) => ({ ...b, stale: true })),
  })
  db.run("INSERT INTO message_unsends VALUES (11)")
  expect(page({ seq: 2 })).toMatchObject({
    stale: false,
    backlinks: backlinks.slice(1).map((b) => ({ ...b, stale: true })),
  })
  db.run("INSERT INTO message_unsends VALUES (2)")
  expect(page(pinned)).toBeNull()
  db.close()
})
