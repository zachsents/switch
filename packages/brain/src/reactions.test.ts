import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import path from "node:path"

import { REACTIONS, ReactToMessage, isTapback } from "./reactions.ts"

const db = new Database(":memory:")
db.run("CREATE TABLE messages (seq INTEGER PRIMARY KEY, space TEXT NOT NULL, attachments TEXT)")
db.run("INSERT INTO messages (seq, space) VALUES (1, 'home')")

const react = (reaction: unknown) => ReactToMessage.handle(db, { seq: 1, reaction })

test("yes and no are tapbacks, after iMessage's six", () => {
  expect(REACTIONS).toEqual([
    "love",
    "like",
    "dislike",
    "laugh",
    "emphasize",
    "question",
    "yes",
    "no",
  ])
  expect(isTapback("yes")).toBe(true)
  expect(isTapback("no")).toBe(true)
})

test("the core takes every tapback, an emoji and a take-back", () => {
  for (const r of [...REACTIONS, "🔥", null]) {
    expect(react(r)).not.toHaveProperty("reject")
  }
})

test("the core still refuses a reaction that's neither", () => {
  for (const r of ["maybe", "Yes", "NO", "yes ", "", "ok", 1]) {
    expect(react(r)).toHaveProperty("reject")
  }
})

// The desktop and the iPhone keep the list in their own languages: each the same, in this order.
const root = path.join(import.meta.dir, "../../..")
const read = async (file: string) => await Bun.file(path.join(root, file)).text()

test("desktop-gpui's tapbacks are the brain's", async () => {
  const rust = await read("apps/desktop-gpui/src/tapback.rs")
  const list = /pub const REACTIONS: \[&str; \d+\] = \[(?<list>[^\]]*)\]/u.exec(rust)?.groups?.list
  expect([...(list ?? "").matchAll(/"(?<name>\w+)"/gu)].map((m) => m.groups?.name)).toEqual([
    ...REACTIONS,
  ])
})

test("the iPhone's tapbacks are the brain's", async () => {
  const swift = await read("apps/iphone/Switchboard/Core/Brain.swift")
  const list = /enum Tapback: String, CaseIterable, Hashable \{\s*case (?<list>[^\n]*)/u.exec(swift)
    ?.groups?.list
  expect((list ?? "").split(",").map((c) => c.trim())).toEqual([...REACTIONS])
})
