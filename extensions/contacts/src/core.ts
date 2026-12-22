// The rest of Switch, reached the way an agent reaches it: the core's apps over MCP (`/apps`), and
// its loopback routes. What Contacts asks of it: events in the brain, the user's connected Google
// accounts and a fresh token for each, or an action item asking the user to connect one.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Effect } from "effect"
import type { HostShape } from "switch-ext-kit"

import { NO_HOST } from "./heartbeat.ts"
import { isJson, parse, rec, recs, str } from "./json.ts"
import type { Json } from "./json.ts"

export const core = (): string => process.env.SWITCH_URL ?? "http://127.0.0.1:4871"

/** The extension's credential, which a core on another machine wants (loopback alone needs none). */
const headers = (): Record<string, string> =>
  process.env.SWITCH_TOKEN === undefined
    ? {}
    : { authorization: `Bearer ${process.env.SWITCH_TOKEN}` }

/** The host that runs it, once it's serving: connections' tokens come through it, wherever the core is. */
let host: HostShape | null = null

/** Takes connections' tokens through `h` from now on. */
export const tokensThrough = (h: HostShape) => {
  host = h
}

let connected: Promise<Client> | null = null

const open = async () => {
  const client = new Client({ name: "contacts", version: "1" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${core()}/apps`), {
      requestInit: { headers: headers() },
    }),
  )
  return client
}

/** Pauses before each try again: a core restarting (a deploy's swap) answers again within a minute. */
const AGAIN_MS = [2000, 10_000, 30_000]

const once = async (name: string, args: Record<string, unknown>) => {
  connected ??= open()
  const opening = connected
  try {
    const client = await opening
    return { r: await client.callTool({ name, arguments: args }) }
  } catch {
    // The connection (or its session) is gone with the core it was to: the next call opens anew.
    if (connected === opening) {
      connected = null
    }
    return null
  }
}

/** `once`, then again after each pause in `pauses` until the core answers. */
const tries = async (
  name: string,
  args: Record<string, unknown>,
  pauses: readonly number[],
): Promise<Awaited<ReturnType<typeof once>>> => {
  const got = await once(name, args)
  const [pause, ...rest] = pauses
  if (got !== null || pause === undefined) {
    return got
  }
  await Bun.sleep(pause)
  return await tries(name, args, rest)
}

/**
 * Calls another app's tool (`<app>_<tool>`): its structured result, or null if it isn't there or
 * the core can't be reached. A core that doesn't answer is tried again on a new connection, so a
 * stall or a restart passes unnoticed.
 */
export const callCore = (name: string, args: Record<string, unknown>) =>
  Effect.promise(async () => {
    const got = await tries(name, args, AGAIN_MS)
    if (got === null || got.r.isError === true) {
      return null
    }
    const { r } = got
    if (isJson(r.structuredContent)) {
      return r.structuredContent
    }
    const first = Array.isArray(r.content) ? r.content[0] : undefined
    const parsed = parse(first?.type === "text" ? first.text : "null")
    return isJson(parsed) ? parsed : null
  })

/** One event in the brain's log; `payload` parsed. */
export interface BrainEvent {
  readonly seq: number
  readonly id: string
  readonly time: number
  readonly type: string
  readonly source: string
  readonly payload: unknown
}

/** A condition of `brain_query`. */
export interface Where {
  readonly field: string
  readonly op: string
  readonly value?: unknown
}

const PAGE = 500

const brainEvent = (r: Json): BrainEvent => ({
  seq: Number(r.seq),
  id: String(r.id),
  time: Number(r.time),
  type: String(r.type),
  source: String(r.source),
  payload: r.payload,
})

/**
 * The log's events matching `where` after seq `after`, oldest first, a page at a time. `whole` is
 * false when the core stopped answering partway: what's there is still every match up to its last.
 */
export const brainEvents = (where: readonly Where[], after: number) =>
  Effect.gen(function* paging() {
    const events: BrainEvent[] = []
    let last = after
    for (;;) {
      const r = yield* callCore("brain_query", {
        where: [...where, { field: "seq", op: ">", value: last }],
        oldest: true,
        limit: PAGE,
      })
      if (r === null || !Array.isArray(r.events)) {
        return { events, whole: false }
      }
      const page = recs(r.events).map(brainEvent)
      for (const e of page) {
        if (Number.isNaN(e.seq) || e.seq <= last) {
          return { events, whole: false }
        }
        events.push(e)
        last = e.seq
      }
      if (r.events.length < PAGE) {
        return { events, whole: true }
      }
    }
  })

/** What a call that the core didn't answer fails with: trouble that passes, never "not connected". */
export const CORE_AWAY = "Can't reach the core"

/**
 * In `connections_list`'s result, every Google account that granted `scope`, in its order (empty
 * when there's none); undefined when there's no result to read, so a core away is never taken for
 * no account.
 */
export const googleAccountsIn = (r: Json | null, scope: string): string[] | undefined => {
  if (r === null || !Array.isArray(r.connections)) {
    return undefined
  }
  const out: string[] = []
  for (const c of r.connections) {
    const one = rec(c)
    const scopes = Array.isArray(one.scopes) ? one.scopes : []
    const account = str(one.account)
    if (
      one.provider === "google" &&
      account !== "" &&
      scopes.includes(scope) &&
      !out.includes(account)
    ) {
      out.push(account)
    }
  }
  return out
}

/** Every connected Google account that granted `scope`; fails when the core is away. */
export const googleAccounts = (scope: string): Effect.Effect<string[], Error> =>
  Effect.flatMap(callCore("connections_list", {}), (r) => {
    const accounts = googleAccountsIn(r, scope)
    return accounts === undefined ? Effect.fail(new Error(CORE_AWAY)) : Effect.succeed(accounts)
  })

/** Asks the user to connect a Google account: an action item with a Connect button. */
export const askForGoogle: Effect.Effect<unknown> = callCore("connections_request", {
  provider: "google",
})

/** How long the core may take over a token: under the kit's own 60 s, so its silence is told from a refusal. */
const TOKEN_MS = 55_000

/**
 * A token through the host. One the core never answered (no host linked, or nothing said in
 * `waitMs`) is the core away, trouble that passes; what the core did answer stays as it said it.
 */
export const tokenThrough = (h: Pick<HostShape, "token">, account: string, waitMs = TOKEN_MS) =>
  h.token("google", account).pipe(
    Effect.mapError((e) => new Error(e.message === NO_HOST ? CORE_AWAY : e.message)),
    Effect.timeoutOrElse({
      duration: waitMs,
      orElse: () => Effect.fail(new Error(CORE_AWAY)),
    }),
  )

/**
 * A fresh access token from the core, which holds the account's connection: through the host when
 * serving, else (a command run by hand on the core's machine) its loopback route.
 */
export const accessToken = async (account: string): Promise<string> => {
  if (host !== null) {
    return await Effect.runPromise(tokenThrough(host, account))
  }
  const id = encodeURIComponent(`google:${account}`)
  const res = await fetch(`${core()}/connections/token?id=${id}`)
  const t = rec(await res.json().catch(() => ({})))
  if (!res.ok || typeof t.token !== "string") {
    throw new Error(`${account} isn't connected`)
  }
  return t.token
}
