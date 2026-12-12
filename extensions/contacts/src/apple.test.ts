import { describe, expect, test } from "bun:test"

import { answer, stuck } from "./apple.ts"
import type { Ran } from "./apple.ts"

const ok: Ran = { out: "404", err: "", code: 0, hung: false }
const timedOut: Ran = {
  out: "",
  err: "execution error: Error: Error: AppleEvent timed out. (-1712)\n",
  code: 1,
  hung: false,
}
const killed: Ran = { out: "", err: "", code: null, hung: true }

/** Answers in turn, then the last again; how often it was asked and Contacts restarted. */
const contacts = (...answers: Ran[]) => {
  const seen = { asked: 0, restarted: 0 }
  const ask = async () => {
    seen.asked += 1
    return await Promise.resolve(answers[Math.min(seen.asked, answers.length) - 1] ?? ok)
  }
  const restart = async () => {
    seen.restarted += 1
    await Promise.resolve()
  }
  return { seen, ask, restart }
}

/** What a call that should fail failed with. */
const failure = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (error) {
    return String(error)
  }
  return null
}

describe("stuck", () => {
  test("osascript's own AppleEvent timeout is Contacts stuck, as is a kill", () => {
    expect(stuck(timedOut)).toBe(true)
    expect(stuck(killed)).toBe(true)
    expect(stuck({ ...timedOut, err: "execution error: Connection is invalid. (-609)" })).toBe(true)
  })

  test("a script's own error isn't", () => {
    expect(stuck(ok)).toBe(false)
    expect(stuck({ ...ok, code: 1, err: "execution error: Can't get object. (-1728)" })).toBe(false)
  })
})

describe("answer", () => {
  test("a read that times out restarts Contacts and is asked again", async () => {
    const c = contacts(timedOut, ok)
    expect(await answer(c.ask, c.restart, true)).toBe(404)
    expect(c.seen).toEqual({ asked: 2, restarted: 1 })
  })

  test("a write that times out restarts Contacts but isn't sent twice", async () => {
    const c = contacts(timedOut, ok)
    expect(await failure(answer(c.ask, c.restart, false))).toContain("restarted")
    expect(c.seen).toEqual({ asked: 1, restarted: 1 })
  })

  test("stuck even restarted fails once, without restarting again", async () => {
    const c = contacts(timedOut)
    expect(await failure(answer(c.ask, c.restart, true))).toContain("even restarted")
    expect(c.seen).toEqual({ asked: 2, restarted: 1 })
  })

  test("an answer at once restarts nothing", async () => {
    const c = contacts(ok)
    expect(await answer(c.ask, c.restart, true)).toBe(404)
    expect(c.seen).toEqual({ asked: 1, restarted: 0 })
  })

  test("a script's own error is said as it is", async () => {
    const c = contacts({ ...ok, code: 1, err: "execution error: nope (-2700)" })
    expect(await failure(answer(c.ask, c.restart, true))).toContain(
      "Contacts: execution error: nope",
    )
    expect(c.seen.restarted).toBe(0)
  })
})
