// A long tool result is redacted off the thread, as it would be here: a query's 3.6 million
// characters held the core 2 s (Dec 22 00:36:35).
import { afterEach, expect, spyOn, test } from "bun:test"

import { ownSecret, redact, redactRecord } from "./redact.ts"
import { redactElsewhere, redactingRecord, redactingText } from "./redactor.ts"

const startRedactor = () => new Worker(new URL("redactor.fixture.js", import.meta.url))

let stop: (() => void) | null = null
afterEach(() => {
  stop?.()
  stop = null
})

const id = (i: number) => Bun.hash(`a${i}`).toString(36) + Bun.hash(`b${i}`).toString(36)

/** A query's result as an agent gets it, thick with what looks like keys. */
const rows = (n: number) =>
  JSON.stringify({
    events: Array.from({ length: n }, (_, i) => ({
      seq: 5_009_000 + i,
      payload: {
        thread: `task-${i}`,
        delta: `api_key: ${id(i)} then token=${id(-i)}`,
      },
    })),
  })

/** The longest the event loop went without a 10 ms timer firing while `run` ran. */
const heldWhile = async <A>(run: () => Promise<A>) => {
  let last = performance.now()
  let worst = 0
  const timer = setInterval(() => {
    const now = performance.now()
    worst = Math.max(worst, now - last)
    last = now
  }, 10)
  try {
    await Bun.sleep(30)
    const value = await run()
    await Bun.sleep(30)
    return { value, held: worst }
  } finally {
    clearInterval(timer)
  }
}

test("a long result redacted there never holds this thread, and comes out the same", async () => {
  ownSecret("hunter2-the-first-secret", "First key")
  const text = `${rows(12_000)} hunter2-the-first-secret`
  const here = await heldWhile(async () => await redactingText(text))
  stop = redactElsewhere(startRedactor)
  const there = await heldWhile(async () => await redactingText(text))
  expect(there.value === here.value).toBe(true)
  expect(there.value.endsWith("[First key]")).toBe(true)
  // Here it holds the thread all the while: what the test measures is real.
  expect(here.held).toBeGreaterThan(200)
  expect(there.held).toBeLessThan(here.held / 3)
})

test("a secret learned after the thread started is redacted there, in a record too", async () => {
  stop = redactElsewhere(startRedactor)
  const long = rows(1000)
  await redactingText(long)
  ownSecret("correct-horse-battery", "Late key")
  const record = { rows: [long, "correct-horse-battery"], ok: true }
  const out = await redactingRecord(record)
  expect(out).toEqual(redactRecord(record))
  expect(JSON.stringify(out)).not.toContain("correct-horse-battery")
})

test("a thread that fails leaves nothing unredacted", async () => {
  const warned = spyOn(console, "warn").mockImplementation(() => {})
  try {
    stop = redactElsewhere(() => new Worker(new URL("no-such-thread.js", import.meta.url)))
    ownSecret("tr0ub4dor-and-three", "Kept key")
    const text = `${rows(1000)} tr0ub4dor-and-three`
    expect(await redactingText(text)).toBe(redact(text))
    expect(warned).toHaveBeenCalled()
  } finally {
    warned.mockRestore()
  }
})
