// A GitHub hiccup (its gateway giving up, a read timing out) is tried again and never told, and the
// heartbeat says failing only once a failure has outlasted the tries after it.
import { afterAll, expect, test } from "bun:test"
import { Effect } from "effect"
import { Host, ModelError } from "switch-ext-kit"
import type { HostService } from "switch-ext-kit"

let answers: number[] = []
let asked = 0
const server = Bun.serve({
  port: 0,
  fetch: () => {
    asked += 1
    const status = answers.shift() ?? 200
    return Response.json(status === 200 ? { items: [] } : { message: "Server Error" }, {
      status,
      headers: { "x-ratelimit-remaining": "29", "x-ratelimit-resource": "search" },
    })
  },
})
afterAll(async () => {
  await server.stop(true)
})

process.env.GITHUB_PRS_API = `http://localhost:${server.port}`
process.env.GITHUB_PRS_RETRY_MS = "1"
process.env.GH_TOKEN = "test-token"
const { Account, get, LOCAL, patiently, standings } = await import("./github.ts")
const { PERSIST_S, summaryOf } = await import("./sense.ts")

/** A host never asked: the local account's token is the machine's. */
const refused = Effect.fail(new ModelError({ message: "not asked in a test" }))
const noHost = {
  request: () => refused,
  call: () => refused,
  accounts: () => refused,
  token: () => refused,
  follow: () => refused,
}

const asLocal = async <A, E>(e: Effect.Effect<A, E, HostService>) =>
  Effect.runPromise(
    e.pipe(Effect.provideService(Account, LOCAL), Effect.provideService(Host, noHost)),
  )

test("a GET GitHub's gateway fails twice is tried again, and answers", async () => {
  answers = [502, 504]
  asked = 0
  const got = await asLocal(get("search/issues", { q: "is:pr" }))
  expect(got.parsed).toEqual({ items: [] })
  expect(asked).toBe(3)
  // The search's own allowance isn't the account's standing.
  expect(standings.get(LOCAL)?.rate_remaining ?? null).toBeNull()
})

test("one that keeps failing fails, after its tries", async () => {
  answers = [502, 502, 502]
  asked = 0
  const failed = await Effect.runPromise(
    Effect.result(
      get("search/issues", { q: "again" }).pipe(
        Effect.provideService(Account, LOCAL),
        Effect.provideService(Host, noHost),
      ),
    ),
  )
  expect(failed._tag === "Failure" && String(failed.failure)).toMatch(/answered 502/u)
  expect(asked).toBe(3)
})

test("a timeout is tried again; the last one's failure is the one told", async () => {
  let n = 0
  const timingOut = Effect.suspend(() => {
    n += 1
    return n < 3
      ? Effect.fail(new DOMException("The operation timed out.", "TimeoutError"))
      : Effect.succeed({ status: 200 })
  })
  expect(await Effect.runPromise(patiently(timingOut, [1, 1]))).toEqual({ status: 200 })
  n = -10
  const failing = await Effect.runPromise(Effect.result(patiently(timingOut, [1, 1])))
  expect(failing._tag).toBe("Failure")
  expect(n).toBe(-7)
})

test("the heartbeat says failing only once a failure persists", () => {
  const at = 1_000_000_000
  const error = "finding repos as local: TimeoutError: The operation timed out."
  expect(summaryOf({ error: null, failing_since: null }, "Watching", at)).toBe("Watching")
  expect(summaryOf({ error, failing_since: at - 5000 }, "Watching", at)).toBe("Watching")
  expect(summaryOf({ error, failing_since: at - PERSIST_S * 1000 }, "Watching", at)).toBe(
    `Failing: ${error}`,
  )
})
