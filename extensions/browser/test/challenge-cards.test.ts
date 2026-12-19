// Dec 19: three tries at one portal's sign-in each opened a code card of their own, and the three
// stayed in the user's queue (only the browser, their owner, may close them). A sign-in keeps one
// card: a repeat takes over the one before, and a run closes what the run before it left.
import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { cardKey, forgetCard, readCards, rememberCard } from "../src/cards.ts"

const file = () => path.join(mkdtempSync(path.join(tmpdir(), "cards-")), "challenges.json")

test("a sign-in is its site and account, however written", () => {
  expect(cardKey("Portal.example.com", " Me@Example.com ")).toBe(
    cardKey("portal.example.com", "me@example.com"),
  )
  expect(cardKey("portal.example.com", "a@example.com")).not.toBe(
    cardKey("portal.example.com", "b@example.com"),
  )
})

test("a sign-in keeps one card, and a closed one is forgotten", () => {
  const where = file()
  expect(readCards(where)).toEqual([])
  const key = cardKey("portal.example.com", "me@example.com")
  rememberCard({ key, item: "browser-1", at: 1 }, where)
  rememberCard(
    { key: cardKey("other.example.com", "me@example.com"), item: "browser-2", at: 2 },
    where,
  )
  rememberCard({ key, item: "browser-3", at: 3 }, where)
  expect(readCards(where).map((c) => c.item)).toEqual(["browser-2", "browser-3"])
  forgetCard("browser-3", where)
  expect(readCards(where).map((c) => c.item)).toEqual(["browser-2"])
})
