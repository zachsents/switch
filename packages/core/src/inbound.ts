// Webhooks: a provider's events posted to `/in/<extension>/<token>` (on the pages listener, which a
// public proxy such as Tailscale Funnel serves at config's `hooks.url`), handed to that extension's
// `webhook` tool as they came. The token is the extension's own (credentials.ts hookToken), so only
// a provider the extension gave its address to reaches it; the extension checks the provider's own
// signature too. What the tool answers (`{ status, body, headers }`) goes back to the provider. The
// core has an address of its own there, where GitHub says a run ended (runs.ts).
import { Brain } from "@switch/brain"
import { Effect } from "effect"
import { Gateway } from "@switch/gateway"
import type { CallToolResult } from "@modelcontextprotocol/server"

import { CoreConfig } from "./config.ts"
import { isHookToken } from "./credentials.ts"
import { CORE_HOOK, heardRun } from "./runs.ts"

/** The most a provider's post may carry. */
const MOST_BYTES = 1_000_000

const isInbound = (request: Request) => new URL(request.url).pathname.startsWith("/in/")

const answerOf = (result: CallToolResult): Response => {
  if (result.isError === true) {
    return new Response("Failed", { status: 500 })
  }
  const content: unknown = result.structuredContent
  const field = (key: string): unknown =>
    typeof content === "object" && content !== null ? Reflect.get(content, key) : undefined
  const status = field("status")
  const body = field("body")
  const headers = field("headers")
  return new Response(typeof body === "string" ? body : "OK", {
    status: typeof status === "number" ? status : 200,
    headers:
      typeof headers === "object" && headers !== null
        ? Object.fromEntries(
            Object.entries(headers).filter((e): e is [string, string] => typeof e[1] === "string"),
          )
        : {},
  })
}

export const inboundRoute = Effect.gen(function* inbound() {
  const brain = yield* Brain
  const gateway = yield* Gateway
  const { dir } = yield* CoreConfig
  return {
    isInbound,
    fetch: async (request: Request): Promise<Response> => {
      const url = new URL(request.url)
      const [name = "", token = ""] = url.pathname.split("/").slice(2)
      if (name === "" || !isHookToken(dir, name, token)) {
        return new Response("Not found", { status: 404 })
      }
      if (Number(request.headers.get("content-length") ?? 0) > MOST_BYTES) {
        return new Response("Too large", { status: 413 })
      }
      const body = await request.text()
      if (body.length > MOST_BYTES) {
        return new Response("Too large", { status: 413 })
      }
      if (name === CORE_HOOK) {
        await Effect.runPromise(heardRun(body).pipe(Effect.provideService(Brain, brain)))
        return new Response("OK")
      }
      const args = {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        query: Object.fromEntries(url.searchParams),
        body,
      }
      try {
        return answerOf(await gateway.call(`${name}_webhook`, args))
      } catch {
        return new Response("Failed", { status: 502 })
      }
    },
  }
})
