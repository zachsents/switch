// Dec 21: two background tasks' starts (30 and 18 s, a busy machine) and a wake's (6 s) were one error
// that read as chat replies starting late. It counts them all, and says whether a reply was held up.
import { expect, test } from "bun:test"

import { slowStarts } from "./sessions.ts"

const MINUTE = 60_000

test("slow starts in the background say so, and count as they did", () => {
  const say = slowStarts()
  expect(say(29_800, "a", "task", 0)).toEqual({ error: false, text: "a" })
  expect(say(17_900, "b", "task", MINUTE).error).toBe(false)
  expect(say(5800, "c", "wake", 2 * MINUTE)).toEqual({
    error: true,
    text: "Background turns keep starting slowly: 3 within 10 min (task, wake), the last c",
  })
})

test("a reply among them is said first", () => {
  const say = slowStarts()
  say(6000, "a", "reply", 0)
  say(6000, "b", "task", MINUTE)
  expect(say(6000, "c", "completion", 2 * MINUTE).text).toStartWith(
    "Replies keep starting slowly: 3 within 10 min (completion, reply, task)",
  )
})

test("a lock's wait isn't counted, an old start is let go, and a very slow one is an error alone", () => {
  const say = slowStarts()
  say(6000, "a", "reply", 0)
  say(6000, "b", "reply", MINUTE)
  expect(say(6000, "lock", null, 2 * MINUTE).error).toBe(false)
  expect(say(6000, "c", "reply", 11 * MINUTE).error).toBe(false)
  expect(say(30_000, "d", "task", 40 * MINUTE)).toEqual({
    error: true,
    text: "A turn's start took over 30 s: d",
  })
})
