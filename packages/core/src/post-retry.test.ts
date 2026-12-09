// `switch event` and `switch error` wait through a core restarting, not past RETRY_FOR_MS, and
// never ask again after a refusal.
import { expect, test } from "bun:test"

import { postRetrying } from "./post-retry.ts"

const url = new URL("http://core.test/events")

const clock = () => {
  let at = 0
  return {
    now: () => at,
    sleep: async (ms: number) => {
      await Promise.resolve()
      at += ms
    },
  }
}

/** A fetch answering what `answer` gives at each try: a Response, or an Error it throws. */
const faked = (answer: (tries: number) => Response | Error) => {
  let tries = 0
  return {
    tries: () => tries,
    fetch: async () => {
      await Promise.resolve()
      tries += 1
      const a = answer(tries)
      if (a instanceof Error) {
        throw a
      }
      return a
    },
  }
}

test("a core down for a while, then back: the event goes through", async () => {
  const c = clock()
  const f = faked((tries) => {
    if (c.now() >= 20_000) {
      return new Response("ok")
    }
    return tries % 2 === 0 ? new Response("", { status: 502 }) : new Error("ECONNREFUSED")
  })
  const res = await postRetrying(url, { method: "POST" }, { ...c, fetch: f.fetch })
  expect(res instanceof Response && res.ok).toBe(true)
  expect(f.tries()).toBeGreaterThan(2)
})

test("a core that stays down: it stops at the limit with the last error", async () => {
  const c = clock()
  const f = faked(() => new Error("ECONNREFUSED"))
  const res = await postRetrying(url, { method: "POST" }, { ...c, forMs: 60_000, fetch: f.fetch })
  expect(res).toBeInstanceOf(Error)
  expect(c.now()).toBe(60_000)
})

test("a refusal is final: asked once", async () => {
  const c = clock()
  const f = faked(() => new Response("no", { status: 401 }))
  const res = await postRetrying(url, { method: "POST" }, { ...c, fetch: f.fetch })
  expect(res instanceof Response && res.status).toBe(401)
  expect(f.tries()).toBe(1)
})
