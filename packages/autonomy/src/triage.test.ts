import { expect, test } from "bun:test"
import { Effect } from "effect"

import { checkedReply, clip } from "./triage.ts"

const wake = { v: "wake", acts: true, person: true, mentions: ["team"], meets: ["job"] }
const history = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`e${String(i)}`, "i"]))

test("history expands notes by event key and preserves detailed answers", () => {
  const raw = { ...history, e8: "p:Jo shared photos", e11: "n: Order shipped", e17: wake }
  const reply = Effect.runSync(checkedReply(JSON.stringify(raw), 40))
  expect(Object.keys(reply)).toHaveLength(40)
  expect(reply.e8).toEqual({ v: "note", person: true, note: "Jo shared photos" })
  expect(reply.e11).toEqual({ v: "note", person: false, note: "Order shipped" })
  expect(reply.e17).toEqual(wake)
  expect(reply.e39).toEqual({ v: "ignore" })
})

test("no missing or invalid answer advances history, and live replies stay structured", () => {
  for (const e5 of [undefined, "p:", "n: ", "oops", { v: "unknown" }]) {
    const words = JSON.stringify({ ...history, e5 })
    expect(() => Effect.runSync(checkedReply(words, 40))).toThrow()
  }
  expect(() => Effect.runSync(checkedReply(JSON.stringify(history), 10))).toThrow()
  expect(Effect.runSync(checkedReply(JSON.stringify({ e0: wake }), 1)).e0).toEqual(wake)
})

test("triage context never cuts an astral character in half", () => {
  const prefix = "a".repeat(139)
  expect(clip(`${prefix}🌲after`, 140)).toBe(`${prefix}🌲…`)
  expect(clip(`${prefix}🌲`, 140)).toBe(`${prefix}🌲`)
  expect(clip(`${prefix}bc`, 140)).toBe(`${prefix}b…`)
})
