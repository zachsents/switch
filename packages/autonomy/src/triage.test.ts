import { expect, test } from "bun:test"
import { Effect } from "effect"

import { EventId } from "@switch/brain"
import type { StoredEvent } from "@switch/brain"

import {
  answerAll,
  checkedReply,
  clip,
  importOf,
  mergedReply,
  notesText,
  replyOf,
} from "./triage.ts"

const wake = { v: "wake", acts: true, person: true, mentions: ["team"], meets: ["job"] }
const history = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`e${String(i)}`, "i"]))

test("no missing or invalid answer advances history, and live replies stay structured", () => {
  for (const e5 of [undefined, "p:", "n: ", "oops", { v: "unknown" }]) {
    const words = JSON.stringify({ ...history, e5 })
    expect(() => Effect.runSync(checkedReply(words, 40))).toThrow()
  }
  expect(() => Effect.runSync(checkedReply(JSON.stringify(history), 10))).toThrow()
  expect(Effect.runSync(checkedReply(JSON.stringify({ e0: wake }), 1)).e0).toEqual(wake)
})

const note = { v: "note", note: "Order shipped" }
const asked = (text: unknown) => ({
  text: typeof text === "string" ? text : JSON.stringify(text),
  ms: 1,
  cost: 1,
})

test("a reply missing one event's verdict asks just that event again, once", () => {
  const calls: (readonly number[] | undefined)[] = []
  const replies = [asked({ e0: wake, e2: note }), asked({ e0: { ...note, same: "e0" } })]
  const { done, reply } = Effect.runSync(
    answerAll(3, (events) => {
      calls.push(events)
      return Effect.succeed(replies[calls.length - 1] ?? asked(""))
    }),
  )
  expect(calls).toEqual([undefined, [1]])
  expect(reply).toEqual({ e0: wake, e1: { ...note, same: "e1" }, e2: note })
  expect(done.ms).toBe(2)
})

test("a reply in prose asks again, and a second miss still fails the batch", () => {
  let calls = 0
  const prose = asked("yo, good question. it was a real gap")
  const failed = Effect.runSync(
    Effect.flip(
      answerAll(1, () => {
        calls += 1
        return Effect.succeed(prose)
      }),
    ),
  )
  expect(calls).toBe(2)
  expect(failed.message).toContain("Missing triage verdict for e0 of 1")
  expect(failed.message).toContain("wasn't a JSON object")
  expect(failed.message).not.toContain("good question")
})

test("an answered reply is asked once, and merging maps a re-asked event's ids back", () => {
  let calls = 0
  Effect.runSync(
    answerAll(1, () => {
      calls += 1
      return Effect.succeed(asked({ e0: wake }))
    }),
  )
  expect(calls).toBe(1)
  expect(replyOf("", 2).missing).toEqual([0, 1])
  expect(mergedReply({ e0: note }, [1, 3], { e0: note, e1: { ...note, same: "e0" } })).toEqual({
    e0: note,
    e1: note,
    e3: { ...note, same: "e1" },
  })
})

test("triage context never cuts an astral character in half", () => {
  const prefix = "a".repeat(139)
  expect(clip(`${prefix}🌲after`, 140)).toBe(`${prefix}🌲…`)
  expect(clip(`${prefix}🌲`, 140)).toBe(`${prefix}🌲`)
  expect(clip(`${prefix}bc`, 140)).toBe(`${prefix}b…`)
})

const text = (seq: number, at: number, over: Partial<StoredEvent> = {}): StoredEvent => ({
  seq,
  id: EventId.make(`texts:imessage:${String(seq)}:read`),
  time: at,
  type: "texts.message",
  v: 1,
  source: "texts",
  payload: { message: { at, unread: false, text: "hi" } },
  ...over,
})

test("only the known import's old messages pass unsorted", () => {
  const old = Date.UTC(2022, 0, 21)
  expect(importOf(text(3_897_865, old))).toBe("texts-icloud-2026-12-13")
  expect(importOf(text(3_630_428, old))).toBe("texts-icloud-2026-12-13")
  expect(importOf(text(4_037_077, old))).toBe("texts-icloud-2026-12-13")
  // Before the import, after history was held, or sent since the database began: sorted.
  expect(importOf(text(3_630_427, old))).toBeUndefined()
  expect(importOf(text(4_037_078, old))).toBeUndefined()
  expect(importOf(text(3_897_865, 1_796_758_685_040))).toBeUndefined()
  expect(importOf(text(4_037_000, 1_797_211_804_994))).toBeUndefined()
  // Read late about a new message, or another source's record: sorted.
  expect(importOf(text(3_900_000, old, { time: 1_797_211_804_994 }))).toBeUndefined()
  expect(importOf(text(3_900_000, old, { source: "mail" }))).toBeUndefined()
  expect(importOf(text(3_900_000, old, { type: "texts.chat" }))).toBeUndefined()
})

// Dec 21: a wake's turn started 5.8 s late, all of it a model session compressing 20 notes to 500
// characters. What a turn waits on is only ever the notes themselves.
const at = (minute: number, words: string, verdict = "note", home = 1) => ({
  home,
  verdict,
  note: words,
  time: new Date(2026, 11, 21, 19, minute).getTime(),
})

test("a space's notes reach a turn whole, the same words once", () => {
  const notes = [
    at(1, "Inbox: 3480 unread"),
    at(2, "PR 71 passed"),
    at(3, "Inbox: 3480 unread"),
    at(4, "Rod order shipped", "wake", 0),
  ]
  const lines = notesText(notes).split("\n")
  expect(lines).toHaveLength(3)
  expect(lines[0]).toEndWith("PR 71 passed")
  expect(lines[1]).toEndWith("Inbox: 3480 unread (2 times)")
  expect(lines[2]).toEndWith("Rod order shipped (mentioned)")
  expect(notesText([])).toBe("")
})

test("too many notes keep what woke the space, then the newest, and count the rest", () => {
  const notes = [
    at(0, "Payment failed", "wake"),
    ...Array.from({ length: 50 }, (_, i) => at(i + 1, `Build ${String(i)} passed`)),
  ]
  const kept = notesText(notes, 300)
  const lines = kept.split("\n")
  expect(kept.length).toBeLessThan(380)
  expect(lines[0]).toStartWith(`- (${String(51 - (lines.length - 1))} more not shown`)
  expect(lines[1]).toEndWith("Payment failed")
  expect(lines.at(-1)).toEndWith("Build 49 passed")
})
