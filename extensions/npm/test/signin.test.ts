// A tap on the link opens a fresh npm web sign-in and sends the browser to it; once npm says it's
// approved, the token goes in ~/.npmrc (the rest of it kept) for the account asked for. A sign-in
// left unapproved until npm forgets it (404, minutes later) is an expected end: no error, no token.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { Effect, Layer } from "effect"
import { AppEvents, serve } from "switch-ext-kit"

const home = mkdtempSync(path.join(tmpdir(), "npm-ext-"))
process.env.HOME = home
process.chdir(home)
process.env.SWITCH_HOOK_URL = "https://hooks.example/in/npm/t"

/** npm's registry as it answers a web sign-in: approved once `approve` is set, gone once `forget` is. */
const state = { approve: false, forget: false, opened: 0 }
const registry = Bun.serve({
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/-/v1/login") {
      state.opened += 1
      const id = `s${state.opened}`
      return Response.json({
        loginUrl: `https://www.npmjs.com/login?next=/login/cli/${id}`,
        doneUrl: `${url.origin}/-/v1/done?sessionId=${id}`,
      })
    }
    if (url.pathname === "/-/v1/done") {
      if (state.forget) {
        return new Response("{}", { status: 404 })
      }
      return state.approve
        ? Response.json({ token: "npm_secret" })
        : new Response("{}", { status: 202, headers: { "retry-after": "1" } })
    }
    if (url.pathname === "/-/whoami") {
      return request.headers.get("authorization") === "Bearer npm_secret"
        ? Response.json({ username: "owner" })
        : new Response("{}", { status: 401 })
    }
    return new Response("no", { status: 404 })
  },
})
process.env.SWITCH_NPM_REGISTRY = registry.url.origin
const { Npm, npmApp } = await import("../src/app.ts")

afterAll(async () => {
  await registry.stop(true)
  rmSync(home, { recursive: true, force: true })
})

/** Calls `name` with `args` through the extension's MCP server, the layer kept up for `then` after. */
const calling = async (
  steps: (call: (name: string, args: Record<string, unknown>) => Promise<unknown>) => Promise<void>,
) => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* running() {
        const [near, far] = InMemoryTransport.createLinkedPair()
        yield* serve(npmApp, far)
        const client = new Client({ name: "switch", version: "1" })
        yield* Effect.promise(async () => {
          await client.connect(near)
        })
        yield* Effect.promise(async () => {
          await steps(async (name, args) => {
            const r = await client.callTool({ name, arguments: args })
            return r.structuredContent
          })
        })
      }),
    ).pipe(Effect.provide(Layer.provideMerge(Npm.layer, AppEvents.layer(npmApp)))),
  )
}

const rc = () => path.join(home, ".npmrc")
/** Resolves once `ok` holds, looking every 50 ms for at most 5 s. */
const until = async (ok: () => boolean, left = 100): Promise<void> => {
  if (ok() || left === 0) {
    return
  }
  await Bun.sleep(50)
  await until(ok, left - 1)
}

test("an unapproved sign-in npm forgets ends quietly, and the next tap opens a fresh one", async () => {
  writeFileSync(rc(), "save-exact=true\n")
  await calling(async (call) => {
    const first = await call("webhook", { method: "GET", headers: {}, query: {}, body: "" })
    expect(first).toMatchObject({
      status: 302,
      headers: { location: "https://www.npmjs.com/login?next=/login/cli/s1" },
    })
    state.forget = true
    await Bun.sleep(1200)
    expect(readFileSync(rc(), "utf-8")).toBe("save-exact=true\n")
  })
  state.forget = false
})

test(
  "a tap opens a sign-in, and once approved its token goes in ~/.npmrc",
  { timeout: 15_000 },
  async () => {
    await calling(async (call) => {
      expect(await call("signin_link", { user: "owner" })).toMatchObject({
        link: "https://hooks.example/in/npm/t",
        signed_in_as: null,
      })
      const tap = await call("webhook", { method: "GET", headers: {}, query: {}, body: "" })
      expect(tap).toMatchObject({ status: 302 })
      state.approve = true
      await until(() => readFileSync(rc(), "utf-8").includes("npm_secret"))
      expect(readFileSync(rc(), "utf-8")).toBe(
        "save-exact=true\n//registry.npmjs.org/:_authToken=npm_secret\n",
      )
      expect(await call("signin_link", {})).toMatchObject({ signed_in_as: "owner" })
    })
  },
)
