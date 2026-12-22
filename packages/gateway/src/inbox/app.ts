// The inbox: every extension's messages in one place, read from the brain, each with its sender
// linked to Contacts. Any event carrying `sender` and `message` is a message; it knows no
// extension. Its widgets: the inbox, for Home, and a conversation's messages, which a `thread` call
// shows in chat.
import type { Database } from "bun:sqlite"
import { Brain, defineRead } from "@switch/brain"
import { Effect, Schema } from "effect"

import { BASIC_CATALOG, defineApp, isJson, messageOf, SWITCH_CATALOG, tool } from "switch-ext-kit"
import type { Received as Message, Sender } from "switch-ext-kit"
import { stranger } from "./contacts.ts"
import type { Person } from "./contacts.ts"
import type { Directory } from "./owners.ts"
import { ContactOwners, candidates, noOne, ownerOf } from "./owners.ts"
import { MESSAGE_TYPES, messagesIn, reactionsOn, saidWith } from "./people.ts"
import type { Reacted } from "./people.ts"

// Bound the response per contact as well as overall: one busy chat must not
// crowd quieter people out of the history.
const PER_PERSON = 100
const MAX_RESULTS = 10_000
const READ_MS = 12_000

interface Row {
  readonly time: number
  readonly type: string
  readonly payload: string
}

const parse: (json: string) => unknown = JSON.parse

/** Each message once, its latest state (an extension records one again as it's read or relabeled). */
const recent = (db: Database): Message[] => {
  const rows = db
    .query<Row, []>(
      `SELECT time,type,payload FROM events WHERE type IN (${MESSAGE_TYPES}) ORDER BY seq DESC LIMIT 2000`,
    )
    .all()
  const seen = new Set<string>()
  const out: Message[] = []
  for (const r of rows) {
    const m = messageOf(r.type, parse(r.payload), r.time)
    if (m !== null && !seen.has(m.id)) {
      seen.add(m.id)
      out.push(m)
    }
  }
  return out.toSorted((a, b) => b.at - a.at)
}

const whoOf = (directory: Directory, m: { readonly sender: Sender }) => {
  if (m.sender.me === true) {
    return "Me"
  }
  const owner = ownerOf(directory, m.sender)
  const linked = owner === null ? null : directory.names.get(owner)?.[0]
  return linked ?? m.sender.name ?? m.sender.handle
}

const clip = (text: string, n: number) => {
  const flat = text.replaceAll(/\s+/gu, " ").trim()
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat
}

interface Conversation {
  readonly conversation: string
  readonly channel: string
  readonly name: string
  readonly person: string | null
  readonly text: string
  readonly unread: number
  readonly at: number
}

const conversations = (db: Database, limit: number, directory: Directory): Conversation[] => {
  const by = new Map<string, Message[]>()
  for (const m of recent(db)) {
    const list = by.get(m.conversation) ?? []
    list.push(m)
    by.set(m.conversation, list)
  }
  return (
    [...by.entries()]
      // What only the user said isn't anything to read.
      .filter(([, ms]) => ms.some((m) => m.sender.me !== true))
      .map(([conversation, ms]): Conversation => {
        const [latest] = ms
        const them = ms.find((m) => m.sender.me !== true) ?? latest
        const subject = ms.find((m) => m.subject !== undefined && m.subject !== "")?.subject
        return {
          conversation,
          channel: latest?.channel ?? "",
          name: them === undefined ? "" : whoOf(directory, them),
          person: them === undefined ? null : ownerOf(directory, them.sender),
          text: clip(subject ?? latest?.text ?? "", 80),
          unread: ms.filter((m) => m.unread === true).length,
          at: latest?.at ?? 0,
        }
      })
      .toSorted((a, b) => b.unread - a.unread || b.at - a.at)
      .slice(0, limit)
  )
}

const conversationsRead = defineRead(
  "gateway/inbox/conversations",
  (db, limit: number, directory: Directory) => conversations(db, limit, directory),
)

const inbox = tool(
  "inbox",
  {
    description:
      "Conversations across every channel, unread first: who (linked to Contacts), the latest line, how many unread.",
    readOnly: true,
    input: Schema.Struct({ limit: Schema.optionalKey(Schema.Number) }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const brain = yield* Brain
      // The list never waits for Contacts: while it's away (a restart's relink), senders show
      // unlinked, as they are, and link again at the next look.
      const owners = yield* (yield* ContactOwners).ownersNow.pipe(
        Effect.catch(() => Effect.succeed(noOne)),
      )
      const list = yield* brain.read(conversationsRead, input.limit ?? 8, owners)
      return {
        unread: list.reduce((n, c) => n + c.unread, 0),
        conversations: list.map((c) => ({
          ...c,
          time: hhmm(c.at),
          line: `${c.name}: ${c.text}`,
          needsYou: c.unread > 0,
        })),
      }
    }),
)

/** A message as a conversation's line shows it, with the reactions on it. */
const shown = (
  directory: Directory,
  m: Message,
  channels: boolean,
  on: ReadonlyMap<string, readonly Reacted[]>,
) => {
  const who = whoOf(directory, m)
  const reactions = (on.get(m.id) ?? []).map((r) => ({
    who: whoOf(directory, r),
    emoji: r.emoji,
  }))
  const marks = reactions.map((r) => ` [${r.emoji} ${r.who}]`).join("")
  return {
    who,
    mine: m.sender.me === true,
    channel: m.channel ?? "",
    text: clip(
      m.subject === undefined || m.subject === "" ? m.text : `${m.subject}: ${m.text}`,
      400,
    ),
    at: m.at,
    time: hhmm(m.at),
    ...(reactions.length > 0 && { reactions }),
    line: `${who}${channels ? ` (${m.channel ?? ""})` : ""}: ${clip(m.text, 200)}${marks}`,
  }
}

const none = { title: "", channel: "", conversation: "", messages: [] }

/** Everything with one person on every channel, oldest first. */
const withPerson = (db: Database, p: Person, limit: number, directory: Directory) => {
  const ms = saidWith(db, messagesIn(db), p, Math.max(1, Math.min(1000, limit)), true).toReversed()
  const channels = [...new Set(ms.map((m) => m.channel ?? ""))]
  const on = reactionsOn(db, ms)
  return {
    title: p.name,
    ...(p.id === "" ? {} : { person: p.id }),
    handles: p.handles,
    channel: channels.join(", "),
    conversation: ms.at(-1)?.conversation ?? "",
    conversations: [...new Set(ms.map((m) => m.conversation))],
    messages: ms.map((m) => shown(directory, m, channels.length > 1, on)),
  }
}

/** One conversation by its id, or everything with a person (`with`): what `thread` shows. */
const threadRead = defineRead(
  "gateway/inbox/thread",
  (
    db,
    input: { readonly conversation?: string; readonly with?: string; readonly limit?: number },
    directory: Directory,
  ) => {
    const who = input.conversation === undefined ? input.with : undefined
    if (who !== undefined) {
      const people = candidates(directory, who)
      const [one] = people
      if (people.length > 1) {
        return {
          ...none,
          candidates: people.map((p) => ({ person: p.id, name: p.name, handles: p.handles })),
        }
      }
      const p = one ?? stranger(who)
      if (
        one === undefined &&
        (p?.keys.some((key) => directory.shared.has(key)) === true || who.trim().startsWith("@"))
      ) {
        return none
      }
      if (p !== null) {
        return withPerson(db, p, input.limit ?? 20, directory)
      }
    }
    // Someone Contacts doesn't know, by the name they write under.
    const all = recent(db)
    const want = who?.toLowerCase()
    const first =
      input.conversation === undefined
        ? all.find(
            (m) =>
              want === undefined ||
              m.sender.handle.toLowerCase().includes(want) ||
              whoOf(directory, m).toLowerCase().includes(want),
          )
        : all.find((m) => m.conversation === input.conversation)
    if (first === undefined) {
      return none
    }
    const ms = all
      .filter((m) => m.conversation === first.conversation)
      .slice(0, input.limit ?? 12)
      .toReversed()
    const them = ms.find((m) => m.sender.me !== true) ?? first
    const on = reactionsOn(db, ms)
    return {
      title: whoOf(directory, them),
      channel: first.channel,
      conversation: first.conversation,
      messages: ms.map((m) => shown(directory, m, false, on)),
    }
  },
)

const thread = tool(
  "thread",
  {
    description:
      "Messages, oldest first, each with the reactions on it: one conversation by its id from inbox, or everything with a person on every channel. A person is found by who they are (name, phone, email, @handle or Contacts id): every phone, email and handle Contacts has for them, on texts, email and the rest. A name that fits several people returns them as candidates. Shows as a card in chat.",
    readOnly: true,
    input: Schema.Struct({
      conversation: Schema.optionalKey(Schema.String),
      with: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Number),
    }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const brain = yield* Brain
      return yield* brain.read(threadRead, input, yield* (yield* ContactOwners).owners)
    }),
)

interface Evidence {
  person: string
  record: string
  channel: string
  at: number
  text: string
}

const balanced = (byPerson: Map<string, Map<string, Evidence>>) => {
  const lists = [...byPerson.values()].map((items) =>
    [...items.values()].toSorted((a, b) => b.at - a.at).slice(0, PER_PERSON),
  )
  const found: Evidence[] = []
  for (let i = 0; i < PER_PERSON && found.length < MAX_RESULTS; i += 1) {
    for (const list of lists) {
      const item = list[i]
      if (item !== undefined) {
        found.push(item)
      }
      if (found.length === MAX_RESULTS) {
        break
      }
    }
  }
  return found.toSorted((a, b) => b.at - a.at)
}

/** Read-only contact evidence, joined again at read time, never by display name, by `owners`
 * (Contacts' own: each sender key one person holds). Only a sender's own words, not what someone
 * else in that thread said. */
const recallRead = defineRead(
  "gateway/inbox/recall",
  (db, sources: readonly string[], owners: Directory) => {
    const deadline = performance.now() + READ_MS
    // Seek through distinct event types rather than sampling the newest
    // payload: messages and non-messages can share a type.
    const types = db
      .query<{ type: string }, []>(`WITH RECURSIVE t(type) AS (
      SELECT min(type) FROM events UNION ALL
      SELECT (SELECT min(type) FROM events WHERE type>t.type) FROM t WHERE t.type IS NOT NULL)
      SELECT type FROM t WHERE type IS NOT NULL`)
      .all()
      .filter(({ type }) => sources.includes(type.split(".")[0] ?? ""))
    const query = db.query<Row, [string]>(
      "SELECT time,type,payload FROM events WHERE type=? ORDER BY seq DESC",
    )
    const byPerson = new Map<string, Map<string, Evidence>>()
    for (const { type } of types) {
      const counts = new Map<string, number>()
      for (const r of query.iterate(type)) {
        if (performance.now() > deadline) {
          throw new Error("Inbox history exceeded its read deadline")
        }
        const payload = parse(r.payload)
        const m = messageOf(r.type, payload, r.time)
        if (m === null || m.sender.agent === true) {
          continue
        }
        const person = ownerOf(owners, m.sender)
        if (person === null) {
          continue
        }
        const items = byPerson.get(person) ?? new Map<string, Evidence>()
        const id = JSON.stringify([m.extension, m.conversation, m.id])
        const count = counts.get(person) ?? 0
        if (items.has(id) || count >= PER_PERSON) {
          continue
        }
        counts.set(person, count + 1)
        byPerson.set(person, items)
        const data = isJson(payload) ? payload.data : null
        const facts = isJson(data) ? data.facts : null
        const link =
          isJson(facts) && typeof facts.link === "string" && facts.link.startsWith("https://")
            ? facts.link
            : null
        items.set(id, {
          person,
          record: link ?? m.conversation,
          channel: m.channel ?? m.extension,
          at: m.at,
          text: clip([m.subject, m.text].filter(Boolean).join(" · "), 500),
        })
      }
    }
    return { conversations: balanced(byPerson) }
  },
)

const recall = tool(
  "recall",
  {
    description: "Recent message evidence from named sources for uniquely linked contacts.",
    appOnly: true,
    readOnly: true,
    input: Schema.Struct({ sources: Schema.Array(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* recalling() {
      const owners = yield* (yield* ContactOwners).owners
      const brain = yield* Brain
      return yield* brain.read(recallRead, input.sources, owners)
    }),
)

/** Today's as a clock time, earlier days as a date. */
const hhmm = (at: number) => {
  const d = new Date(at)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString("en-US", { month: "short", day: "numeric" })
}

const surface = (id: string, components: readonly Record<string, unknown>[]) => [
  { version: "1.0", createSurface: { surfaceId: id, catalogId: SWITCH_CATALOG } },
  { version: "1.0", updateComponents: { surfaceId: id, components } },
]

export const inboxApp = defineApp<Brain | ContactOwners>({
  name: "inbox",
  version: "1",
  instructions:
    "The user's messages on every channel, in one place; thread finds everything with a person by who they are. Each channel's extension has its own tools to search, read and send.",
  tools: [inbox, thread, recall],
  widgets: [
    {
      name: "inbox",
      title: "Inbox",
      surfaces: ["space"],
      resource: "ui://inbox/inbox",
      tool: "inbox",
      jot: `
col @conversations
  row
    caption ^time minw:17
    mark needs:^needsYou
    text ^line grow truncate
`,
      // A line per conversation, the house's Slot in A2UI's List: when, a hand while it's unread, who
      // and what.
      a2ui: () =>
        surface("inbox", [
          {
            id: "root",
            component: "List",
            catalogId: BASIC_CATALOG,
            children: { componentId: "row", path: "/conversations" },
          },
          {
            id: "row",
            component: "Slot",
            time: { "@path": "time" },
            title: { "@path": "line" },
            needsYou: { "@path": "needsYou" },
          },
        ]),
    },
    {
      name: "messages",
      title: "Messages",
      surfaces: ["chat"],
      resource: "ui://inbox/messages",
      tool: "thread",
      jot: `
col @messages gap:1
  row
    caption ^time minw:17
    text ^line grow truncate
`,
      // The conversation, a line per message: when, who and what.
      a2ui: () =>
        surface("messages", [
          {
            id: "root",
            component: "List",
            catalogId: BASIC_CATALOG,
            children: { componentId: "message", path: "/messages" },
          },
          {
            id: "message",
            component: "Slot",
            time: { "@path": "time" },
            title: { "@path": "line" },
          },
        ]),
    },
  ],
})
