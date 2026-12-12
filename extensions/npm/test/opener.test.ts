// Dec 12: a sign-in opened through the link answered 403 to another client asking after it, while
// one opened and followed by the same client said "waiting". So the extension follows each sign-in
// itself, as the one that opened it, and says what npm answers it (npm.signin) for a check to read
// instead of asking npm; taps at once (a preview and the open) share one sign-in, and a HEAD opens none.
import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Client } from "@modelcontextprotocol/client"
import { InMemoryTransport } from "@modelcontextprotocol/server"
import { Effect, Layer } from "effect"
import { AppEvents, serve } from "switch-ext-kit"

const home = mkdtempSync(path.join(tmpdir(), "npm-opener-"))
process.env.HOME = home
process.chdir(home)
process.env.SWITCH_HOOK_URL = "https://hooks.example/in/npm/t"

/** npm's registry as seen: a sign-in's done address answers only the client that opened it. */
const opened = new Map<string, string>()
const registry = Bun.serve({
  port: 0,
  fetch: (request) => {
    const url = new URL(request.url)
    const agent = request.headers.get("user-agent") ?? ""
    if (url.pathname === "/-/v1/login") {
      const id = `s${opened.size + 1}`
      opened.set(id, agent)
      return Response.json({
        loginUrl: `https://www.npmjs.com/login?next=/login/cli/${id}`,
        doneUrl: `${url.origin}/-/v1/done?sessionId=${id}`,
      })
    }
    if (url.pathname === "/-/v1/done") {
      const by = opened.get(url.searchParams.get("sessionId") ?? "")
      if (by === undefined) {
        return new Response("{}", { status: 404 })
      }
      return by === agent
        ? new Response("{}", { status: 202, headers: { "retry-after": "1" } })
        : Response.json({ message: "forbidden" }, { status: 403 })
    }
    return new Response("{}", { status: 404 })
  },
})
process.env.SWITCH_NPM_REGISTRY = registry.url.origin
const { Npm, npmApp } = await import("../src/app.ts")
const outbox = path.join(home, "events.db")

afterAll(async () => {
  await registry.stop(true)
  rmSync(home, { recursive: true, force: true })
})

const tap = (method = "GET") => ({ method, headers: {}, query: {}, body: "" })

/** npm.signin as emitted, oldest first. */
const signins = (): unknown[] => {
  const db = new Database(outbox, { readonly: true })
  const rows = db
    .query<{ data: string }, []>("SELECT data FROM outbox WHERE name = 'npm.signin' ORDER BY seq")
    .all()
  db.close()
  return rows.map((r): unknown => JSON.parse(r.data))
}
const waited = () =>
  signins().some(
    (s) => typeof s === "object" && s !== null && "state" in s && s.state === "waiting",
  )

/** Calls the extension's webhook tool through `client`. */
const calling = (client: Client) => async (args: Record<string, unknown>) => {
  const r = await client.callTool({ name: "webhook", arguments: args })
  return r.structuredContent
}

const until = async (ok: () => boolean, left = 100): Promise<void> => {
  if (ok() || left === 0) {
    return
  }
  await Bun.sleep(50)
  await until(ok, left - 1)
}

test("taps at once share one sign-in, a HEAD opens none, and npm's answer to its opener is said", async () => {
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
          const call = calling(client)
          expect(await call(tap("HEAD"))).toMatchObject({ status: 200 })
          expect(opened.size).toBe(0)
          const [a, b] = await Promise.all([call(tap()), call(tap())])
          expect(opened.size).toBe(1)
          expect(a).toEqual(b)
          await until(waited)
          expect(signins()).toEqual([
            { entity: "npm-signin:s1", state: "opened", status: null, why: null },
            { entity: "npm-signin:s1", state: "waiting", status: 202, why: null },
          ])
        })
      }),
    ).pipe(Effect.provide(Layer.provideMerge(Npm.layer, AppEvents.layer(npmApp, outbox)))),
  )
})
