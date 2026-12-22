// A reaction shows on the message it's on, each person's last recorded one, and is no message itself.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { messageOf } from "switch-ext-kit"

import { MESSAGE_TYPES, reactionsOn } from "./people.ts"

const THEM = { handle: "+15550100000", via: "phone" }
const ME = { handle: "me", via: "phone", me: true }

const log = () => {
  const db = new Database(":memory:")
  db.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, time INTEGER, type TEXT, payload TEXT)")
  const add = (type: string, payload: object) =>
    db
      .query("INSERT INTO events (time, type, payload) VALUES (0, ?, ?)")
      .run(type, JSON.stringify(payload))
  const react = (sender: object, emoji: string, more: object = {}) =>
    add("chat.reaction", {
      stream: "reactions/chat",
      sender,
      data: { reaction: { message: "m1", conversation: "c", emoji, at: 1, ...more } },
    })
  return { db, add, react }
}

test("each person's last reaction stands on its message, less those taken off", () => {
  const { db, add, react } = log()
  const payload = { sender: ME, message: { id: "m1", conversation: "c", text: "friday?", at: 1 } }
  add("chat.message", payload)
  react(THEM, "❤️")
  react(THEM, "👍")
  react(ME, "😂")
  react(ME, "😂", { removed: true })
  react(THEM, "🔥", { message: "elsewhere" })
  const m = messageOf("chat.message", payload, 1)
  const on = reactionsOn(db, m === null ? [] : [m])
  expect([...on]).toEqual([["m1", [{ sender: THEM, emoji: "👍" }]]])
  const types = db.query<{ type: string }, []>(MESSAGE_TYPES).all()
  expect(types).toEqual([{ type: "chat.message" }])
})
