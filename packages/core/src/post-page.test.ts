import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { EventId, messageLinks, messageReplies, PostMessage } from "@switch/brain"
import { clientView } from "./view.ts"

test("Reader post page round trips exact refs and flags old links across identical edits", () => {
  const db = new Database(":memory:")
  db.run(`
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

test("the post index rebuilds on an offline backup without changing the event log", () => {
  const old = new Database(":memory:")
  old.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT, payload TEXT)")
  old.run("CREATE INDEX events_type ON events(type,seq)")
  const rows = [
    {type: "message.posted", payload: {space:"home",text:"old"}},
    {type: "message.edited", payload: {seq:1,was:"old",text:"new"}},
    {type: "message.posted", payload: {space:"home",text:"reply",replyTo:[{kind:"message",seq:1,text:"new"}]}},
  ]
  for (const [i, r] of rows.entries()) {
    old.run("INSERT INTO events VALUES(?,?,?)",[i+1,r.type,JSON.stringify(r.payload)])
  }
  const backup = old.serialize()
  const log = (db: Database) => db.query("SELECT * FROM events ORDER BY seq").all()
  for (const db of [Database.deserialize(backup),Database.deserialize(backup)]) {
    expect(log(db)).toEqual(log(old))
    db.transaction(() => {
      db.run(messageLinks.create)
      for (const [i, r] of rows.entries()) {
        for (const h of messageLinks.on) {
          if (h.type === r.type) {
            h.apply(db,{seq:i+1,id:EventId.make(String(i)),time:0,source:"desktop",v:1,...r})
          }
        }
      }
    })()
    expect(db.query("SELECT * FROM message_links").all()).toEqual([{target:1,post:3,parent:0}])
    expect(db.query("SELECT * FROM post_changes").all()).toEqual([{post:1,revision:2}])
    expect(log(db)).toEqual(log(old))
    expect(db.query("PRAGMA integrity_check").get()).toEqual({integrity_check:"ok"})
    db.close()
  }
  old.close()
})
