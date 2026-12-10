import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Redacted } from "effect"
import type { Machine } from "./hosts.ts"
import { claudeCredential, lentHost } from "./lend.ts"

const realFetch = globalThis.fetch
const dirs: string[] = []
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.SWITCH_CANARY
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true })
  }
})

/** A login whose access token lapses within the hour: due for a refresh. */
const dueLogin = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lend-"))
  dirs.push(dir)
  const oauth = {
    accessToken: "access-old",
    refreshToken: "refresh-old",
    expiresAt: Date.now() + 60 * 60 * 1000,
    scopes: ["user:inference"],
  }
  writeFileSync(path.join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: oauth }))
  return dir
}

const calls = () => {
  const seen: string[] = []
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request) => {
      seen.push(url instanceof Request ? url.url : url.toString())
      return await Promise.resolve(
        Response.json({
          access_token: "access-new",
          refresh_token: "refresh-new",
          expires_in: 28_800,
        }),
      )
    },
    { preconnect: realFetch.preconnect },
  )
  return seen
}

test("a canary never refreshes a login: it would rotate the live core's one refresh token", async () => {
  const dir = dueLogin()
  const seen = calls()
  process.env.SWITCH_CANARY = "true"
  const credential = await Effect.runPromise(claudeCredential(dir))
  expect(seen).toEqual([])
  expect(credential === null ? null : Redacted.value(credential.secret)).toBe("access-old")
  expect(readFileSync(path.join(dir, ".credentials.json"), "utf-8")).toContain("refresh-old")
})

test("the live core refreshes a login that's due, and saves the rotated token", async () => {
  const dir = dueLogin()
  const seen = calls()
  const credential = await Effect.runPromise(claudeCredential(dir))
  expect(seen).toHaveLength(1)
  expect(credential === null ? null : Redacted.value(credential.secret)).toBe("access-new")
  expect(readFileSync(path.join(dir, ".credentials.json"), "utf-8")).toContain("refresh-new")
})

test("a refresh turned down waits before the next try, the token kept meanwhile", async () => {
  const dir = dueLogin()
  let tries = 0
  globalThis.fetch = Object.assign(
    async () => {
      tries += 1
      return await Promise.resolve(
        Response.json(
          { error: { type: "rate_limit_error", message: "Rate limited." } },
          { status: 429 },
        ),
      )
    },
    { preconnect: realFetch.preconnect },
  )
  const first = await Effect.runPromise(claudeCredential(dir))
  const second = await Effect.runPromise(claudeCredential(dir))
  expect(tries).toBe(1)
  expect(first === null ? null : Redacted.value(first.secret)).toBe("access-old")
  expect(second === null ? null : Redacted.value(second.secret)).toBe("access-old")
  expect(readFileSync(path.join(dir, ".credentials.json"), "utf-8")).toContain("refresh-old")
})

test("a refresh that got no answer is marked, and the next read says it was cut off", async () => {
  const dir = dueLogin()
  globalThis.fetch = Object.assign(
    async () => {
      await Promise.resolve()
      throw new TypeError("fetch failed")
    },
    { preconnect: realFetch.preconnect },
  )
  const mark = path.join(dir, ".credentials.refreshing")
  await Effect.runPromise(claudeCredential(dir))
  expect(existsSync(mark)).toBe(true)
  await Effect.runPromise(claudeCredential(dir))
  expect(existsSync(mark)).toBe(false)
})

test("a turn's token never waits on its home's lend", async () => {
  const dir = dueLogin()
  // Hours left: nothing to refresh, so only the lend is in play.
  writeFileSync(
    path.join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "access-old",
        refreshToken: "refresh-old",
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
      },
    }),
  )
  let writes = 0
  const machine = {
    id: "slow-mac",
    home: "/nowhere",
    provides: [],
    env: {},
    awake: () => {},
    reachable: () => false,
    spawn: () => Effect.die(new Error("no spawn")),
    // A Mac too loaded to answer: the lend hangs.
    writeFile: () =>
      Effect.andThen(
        Effect.sync(() => {
          writes += 1
        }),
        Effect.never,
      ),
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(null),
    reap: Effect.succeed(0),
  } satisfies Machine
  const lent = lentHost({ id: "acct", provider: "claude", configDir: dir, machine }, machine)
  const started = Date.now()
  const credential = await Effect.runPromise(lent?.token ?? Effect.succeed(null))
  expect(Date.now() - started).toBeLessThan(1000)
  expect(credential === null ? null : Redacted.value(credential.secret)).toBe("access-old")
  await Bun.sleep(20)
  expect(writes).toBe(1)
})
