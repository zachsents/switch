// The rest of Switch, reached the way an agent reaches it: the core's apps over MCP (`/apps`). What
// Calendar asks of others: autonomy (action items), the brain (an item's answer) and contacts (who
// an attendee is). Each is optional: a missing app or an unreachable core is null, and Calendar goes
// on without it.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { Effect } from "effect"

const url = () => `${process.env.SWITCH_URL ?? "http://127.0.0.1:4871"}/apps`

/** The extension's credential, which a core on another machine wants (loopback alone needs none). */
const headers = (): Record<string, string> =>
  process.env.SWITCH_TOKEN === undefined
    ? {}
    : { authorization: `Bearer ${process.env.SWITCH_TOKEN}` }

let connected: Promise<Client> | null = null

const connect = async () => {
  const client = new Client({ name: "calendar", version: "1" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url()), { requestInit: { headers: headers() } }),
  )
  return client
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Pauses before each try again: a core restarting (a deploy's swap) answers again within a minute. */
const AGAIN_MS = [2000, 10_000, 30_000]

const once = async (name: string, args: Record<string, unknown>) => {
  connected ??= connect()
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

/** `once`, then again on a new connection after each pause in `pauses` until the core answers. */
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
  Effect.promise(async (): Promise<Record<string, unknown> | null> => {
    const got = await tries(name, args, AGAIN_MS)
    if (got === null || got.r.isError === true) {
      return null
    }
    const { r } = got
    try {
      if (isRecord(r.structuredContent)) {
        return r.structuredContent
      }
      const first = Array.isArray(r.content) ? r.content[0] : undefined
      const text = first?.type === "text" ? first.text : "null"
      const parsed: unknown = JSON.parse(text)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  })

/** Connected Google accounts that granted `scope`; null when the core can't say. */
export const googleAccounts = (scope: string) =>
  Effect.map(callCore("connections_list", {}), (r) => {
    if (r === null || !Array.isArray(r.connections)) {
      return null
    }
    return r.connections.flatMap((c: unknown) =>
      isRecord(c) &&
      c.provider === "google" &&
      typeof c.account === "string" &&
      Array.isArray(c.scopes) &&
      c.scopes.includes(scope)
        ? [c.account]
        : [],
    )
  })

/** Asks the user to connect a Google account: an action item with a Connect button. */
export const askForGoogle = callCore("connections_request", { provider: "google" })

/** Only an explicit Approve for the exact item. Done, dismissal and missing history fail closed. */
export const itemApproved = (id: string) =>
  Effect.gen(function* checking() {
    const current = yield* callCore("brain_query", {
      from: "items",
      where: [{ field: "id", op: "==", value: id }],
      fields: ["status", "closed_at"],
    })
    const item: unknown = Array.isArray(current?.rows) ? current.rows[0] : null
    if (!isRecord(item) || item.status !== "answered") {
      return false
    }
    const reply = yield* callCore("brain_query", {
      from: "events",
      where: [
        { field: "type", op: "==", value: "item.answered" },
        { field: "payload.id", op: "==", value: id },
      ],
      fields: ["payload", "time"],
      limit: 1,
    })
    // The log answers under `events`, a projection under `rows`.
    const event: unknown = Array.isArray(reply?.events) ? reply.events[0] : null
    return (
      isRecord(event) &&
      event.time === item.closed_at &&
      isRecord(event.payload) &&
      event.payload.id === id &&
      event.payload.approved === true
    )
  })

/**
 * Contacts' people for these emails: `{email: personId}`. Contacts owns people; until its extension
 * answers `contacts_match`, this is empty.
 */
export const people = (emails: readonly string[]) =>
  emails.length === 0
    ? Effect.succeed<Record<string, string>>({})
    : Effect.map(callCore("contacts_match", { emails }), (r) => {
        const out: Record<string, string> = {}
        const found = r !== null && isRecord(r.people) ? r.people : {}
        for (const [email, id] of Object.entries(found)) {
          if (typeof id === "string") {
            out[email] = id
          }
        }
        return out
      })
