import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect, Logger, Redacted } from "effect"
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
  const machine = {
    id: "slow-mac",
    home: "/nowhere",
    provides: [],
    env: {},
    awake: () => {},
    reachable: () => false,
    spawn: () => Effect.die(new Error("no spawn")),
    // A Mac too loaded to answer: the lend hangs.
    writeFile: () => Effect.never,
    exists: () => Effect.succeed(false),
    realpath: () => Effect.succeed(null),
    reap: Effect.succeed(0),
  } satisfies Machine
  const lent = lentHost({ id: "acct", provider: "claude", configDir: dir, machine }, machine)
  const credential = await Effect.runPromise(lent?.token ?? Effect.succeed(null))
  expect(credential === null ? null : Redacted.value(credential.secret)).toBe("access-old")
})

/** What a run logs, by level and words. */
const logs = () => {
  const said: string[] = []
  const layer = Logger.layer([
    Logger.make(({ logLevel, message }) => {
      said.push(`${logLevel} ${(Array.isArray(message) ? message : [message]).join(" ")}`)
    }),
  ])
  return { said, layer }
}

test("a sign-in that's over is said once and never refreshed again, its token used while it lasts", async () => {
  const dir = dueLogin()
  const seen: string[] = []
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request) => {
      seen.push(url instanceof Request ? url.url : url.toString())
      return await Promise.resolve(
        Response.json(
          { error: "invalid_grant", error_description: "Refresh token expired" },
          { status: 400 },
        ),
      )
    },
    { preconnect: realFetch.preconnect },
  )
  const { said, layer } = logs()
  const first = await Effect.runPromise(claudeCredential(dir).pipe(Effect.provide(layer)))
  const again = await Effect.runPromise(claudeCredential(dir).pipe(Effect.provide(layer)))
  expect(seen).toHaveLength(1)
  for (const credential of [first, again]) {
    expect(credential === null ? null : Redacted.value(credential.secret)).toBe("access-old")
  }
  expect(said.filter((s) => s.includes("sign-in is over"))).toHaveLength(1)
  expect(said.some((s) => s.includes("refresh failed"))).toBe(false)
})

test("a sign-in ending within days says so once, before a refresh is turned down", async () => {
  const dir = dueLogin()
  writeFileSync(
    path.join(dir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "access-old",
        refreshToken: "refresh-ending",
        expiresAt: Date.now() + 8 * 60 * 60 * 1000,
        refreshTokenExpiresAt: Date.now() + 2 * 24 * 60 * 60 * 1000,
      },
    }),
  )
  const { said, layer } = logs()
  await Effect.runPromise(claudeCredential(dir).pipe(Effect.provide(layer)))
  await Effect.runPromise(claudeCredential(dir).pipe(Effect.provide(layer)))
  expect(said.filter((s) => s.includes("its sign-in ends"))).toHaveLength(1)
})
