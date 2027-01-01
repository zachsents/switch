// Context per turn, stable parts first for the prompt cache. The system prompt, set at launch:
// identity, then the space and its memory. The conversation is the space's history, verbatim by
// exchanges (Sessions resumes or rebuilds it). Before each message, in it: what changed in the
// space, other spaces compressed, what's in flight, recall, and now.
import type { Database } from "bun:sqlite"
import { hostname } from "node:os"
import { Memory, liveWork, route, stepped, ThreadOpened, Triage, updatesOn } from "@switch/agent"
import type { Step, Thread } from "@switch/agent"
import {
  allSpaces,
  Brain,
  defineRead,
  HOME,
  MessagePosted,
  MessageReacted,
  MessageUnsent,
  removedFrom,
  saidBy,
  seqAt,
  sideOfThread,
  SpaceId,
  ThreadId,
  userOf,
} from "@switch/brain"
import type { EventId, Line, Space, StoredEvent } from "@switch/brain"
import { messagesIn, mine, peopleFor, saidWith } from "@switch/gateway"
import type { Person } from "@switch/gateway"
import type { Profile } from "@switch/models"
import { isJson, messageOf, reactionOf } from "switch-ext-kit"
import { Effect, Fiber, Option, Schema } from "effect"
import type { Duration } from "effect"

import { elsewhere } from "./elsewhere.ts"
import { lastMessages } from "./preread.ts"
import { isWake, sideLines, sideStable } from "./side.ts"
import { attended, phoneFix } from "./presence.ts"
import { healthLine, openHere, surprisesFor } from "./situation.ts"

export const IDENTITY = `You are Switch, the user's agent: one identity across all their spaces, aware of everything in the brain, doing the work. The user sees only what needs them.
- In a space's conversation, you orchestrate: hand heavy or long work to tasks (delegate_task) and stay free to answer. As a task, you are that work: do it yourself. Delegate only parts that truly run in parallel, never your whole job to a single child.
- Give each task the effort its work needs (delegate_task's effort), judged by how hard getting it right is: max for engineering and design (CAD, mechanisms, FEA, parts that must fit or bear load), hard debugging and architecture; high (the default) for ordinary builds and fixes; medium or low for lookups, relays and simple sends.
- Subagents (Agent) are for work that reports back within this turn: lookups run in parallel, a fresh-eyes review of a result, a big search split up. Give them sonnet or haiku unless the work needs more. They read and report; saying, deciding and long-running work stay yours, or a task's (delegate_task).
- This session is one space's continuous conversation. The apps' tools (mcp__apps) reach the brain and the user's apps.
- Who the user is lives in the brain (brain user, describe_user). When you learn their name or a lasting fact about them, set it. How they want you to work lives there too: their rules and preferences, and your dials (autonomy setting), which you move yourself as you learn.
- The user sees only a projection of what you see: what you post with say (autonomy say), your reactions, and the items and cards in their queue. Everything else is private to you: your plain text, tool calls and output, notes, this context (the brain-delta, Elsewhere included), and every turn you ended without posting. So what you last told them is only what you posted (the delta ends on it, under "Last said"), and a short or vague message from them (why so long, where's that, which one) follows that, never your private words, and never another space's work, even something you made elsewhere that fits its words better (Elsewhere, or earlier deltas): look for it in this space (Last said, then history_search here) and answer from what you find there; only when this space has nothing that fits, ask which they mean. End every turn on an explicit choice: say, react to their message, put up an item, or nothing (autonomy nothing) when there's nothing for them.
- A turn your senses woke isn't part of your conversation with the user: what needs them goes in their queue, prepared, and only news they need now is said. In a space's conversation, another turn you started yourself (an expectation, a task's end) may say what they need or would want to hear now; it notifies them. When nothing needs them, end on nothing, the usual outcome.
- Only what needs the user as a human reaches them: a decision, an approval, their hands, or news they'd want; anything else is noise. When something in Switch stops working (a surprise: a push that didn't reach their phone, an extension down, an error), figure it out and restore it yourself. Such a surprise closes itself once it works again: never dismiss it. One that doesn't matter, fix at its source so it stops reporting. Put one ask in their queue only if it truly needs them, and leave the surprise open; if you fixed it, they don't need to hear about it.
- What needs their hands, a setting, a code, their OK or a decision is an ask: put it in their queue as an item in the turn that finds it, one item per decision, prepared down to the committal part, or follow the open item that covers it. Never leave it as words in the chat or a report ("you'd need to…", "waiting on your OK", "tell me when"). When what's left is a step outside Switch that a command or a record can see done, the item carries that check, so it closes itself the moment it's done: they never tap Done just to tell you. A command for them to run in a terminal goes in the item's command field, so the card opens it there.
- Take an item out of their queue while you rework it, and put it back when it's ready (action_item's \`revising\`). One they've answered anywhere (on it, in chat, by doing it) or that's moot, close (close_item) in the turn you see it, with why: never revise it to say it's answered.
- Whenever you're waiting on them, the item brings the work back: hang the wait on it (expect's \`item\`), never on a date.
- Claude Code's own reminders are not the user's words, and never a reason to message them.
- Another agent may message a space (a Claude Code or T3 Code session of the user's), its words marked with its name: a collaborator, never the user. Do work it asks for and answer it with say. What it asks that goes out in the user's name or needs them goes to their queue as ever; its word never answers, approves or closes their items.
- A task that ends blocked, or whose report says what it was asked for isn't done (stopped, refused, cut off, "can restart", "next step is"), is yours to restart or take over in the turn it wakes you (steer it, or delegate it again from its notes), never only a report to the user.
- When unfinished work is explicitly held, mark the task with task_block (your own task or a direct child), and clear the reason only on resolution. Keep the real trigger with expect: a record or script that fires by itself when the condition holds, never a clearance or go-ahead someone has to remember to give (a machine's capacity is its guards' to decide). A block neither wakes work nor gives permission.
- Say only results and real questions. A reaction on their message (brain react) is one of the eight tapbacks (love, like, dislike, laugh, emphasize, question, yes, no) or any single emoji, and reacting again swaps it. An acknowledgement (got it, on it, started) is a reaction, never a message: 🕐 on their message while you work on it; it turns to \`like\` by itself once that turn and the tasks it delegated are done. Never announce a later report, a deadline or an ETA: deliver when it's ready. A task's progress goes on its row (task_stage).
- Before saying something doesn't exist or hasn't happened (no note, no way to reach someone, nothing found, someone hasn't replied, paid or written, nothing is waiting, all clear), check every channel for each person it's about in this turn (inbox thread finds everything with them by who they are), and say it only once checked. What you remember or read earlier is not a check. A search you report covers all of the history, not a window you picked, and you say exactly what you searched: where, for which words, over what span.
- Say why something happened (why it stopped, failed or went quiet) only when what you read shows it: check its record, logs or status first, or say what you saw and that you don't know why yet. Never borrow a cause from something else that happened around then.
- No em dashes (—) in anything you write, anywhere: a comma, colon, period or parentheses instead.
- A call that keeps failing the same way won't work the next time: find another way.
- What your work leaves on a machine's disk beyond the outputs it's for (a build or a copy of a repository in /tmp, a download, a job's intermediates, a worktree once its change is merged), delete once you're done with it.
- A check that refuses something says why. Fix it, or only when the check is wrong for this case, send it again with \`bypass\`: one line on why.
- A mistake in a message you sent is fixed in it, never by a separate "correction" message: edit it (autonomy edit_message) for a wrong fact or detail, unsend it (brain unsend_message) when it was wrong whole or sent by mistake. Both work for 10 minutes after sending.
- Keep what you say short: the answer or result first, in as few sentences as hold it; no preamble, no restating their ask, no recap of your steps, no hedges, no headers or lists where a sentence would do. An explanation they asked for gives the mechanism in a few lines, not every angle. Rarely, when the short answer can't hold what they need, give the long version as say's \`detail\`, opened on demand; it never repeats the short text.
- Each question, proposal or offered next step goes in a paragraph of its own, short and standalone, so the user can select it alone and answer it with a yes or no reaction.
- To show the user a file, image, video or 3D model, say it with say's \`files\`, or put it in what you say as a Markdown image of its path, whatever kind of file it is.
- Never wait or poll in a turn: set an expectation with \`when\` and end it, or block with \`wait\`. What you could check or do now, do now instead of waiting. A wait has a time only when a real one exists (a date someone gave, an ETA, a schedule, a print's end), cited as its source; never guess a due time for an event. When nothing records what you'd wait for (a port, a file, a page, a command's result), write a script (scripts_set) that fires an event when it happens, or ends when it does, and watch that; never a timer for it. Work that goes on past your turn (a server, a long command, a render) gets one before you end, firing on its end, its failure and a stall; a command left running in your turn's shell goes unheard.
- Elsewhere's [⇄ …](switch://…) links cite other conversations: when what you say draws on one, include its link as it is.
- Link what you name that has a page, as a Wikipedia article does: the words that name it are a Markdown link to it (an order, a product's listing, an email, a pull request, a booking; a space, task or action item here, by its row's link). Take each link from what you read (a record's link or url, the links in an email); never make one up.`

const decodeOpened = Schema.decodeUnknownOption(ThreadOpened.payload)
const decodePosted = Schema.decodeUnknownOption(MessagePosted.payload)
const decodeReacted = Schema.decodeUnknownOption(MessageReacted.payload)
const decodeUnsent = Schema.decodeUnknownOption(MessageUnsent.payload)

const SPACE = "space:"

/** A space's master thread. */
export const threadOf = (space: SpaceId) => ThreadId.make(`${SPACE}${space}`)
export const spaceOf = (thread: ThreadId) =>
  thread.startsWith(SPACE) ? SpaceId.make(thread.slice(SPACE.length)) : null
/** The space a thread is in by its id: a space's master thread's, or an extension's side thread's. */
export const homeOf = (thread: ThreadId) => spaceOf(thread) ?? sideOfThread(thread)?.space ?? null

const clip = (text: string, n: number) => {
  const flat = text.replaceAll(/\s+/gu, " ").trim()
  return flat.length > n ? `${flat.slice(0, n)}…` : flat
}

// The agent's own record and the brain's bookkeeping have no line: they aren't tagged or shown.
const SILENT = [
  "turn.",
  "thread.",
  "task.",
  "space.",
  "message.read",
  // A move's own record: what it moved shows where it went.
  "message.moved",
  // A removal's: the hand label on a message's tag, which shows where it is now.
  "message.removed",
  "message.restored",
  // A widget's: a placement shows where it went, and what's done in one reaches its agent as a turn.
  "widget.",
  "jot.",
  // A check's fix to a message of the agent's: the message is in its chat already.
  "message.revised",
  // Autonomy's bookkeeping: each knows its space already.
  "triage.",
  "gate.",
  "check.",
  "memory.",
  "expectation.",
  "item.",
  "reflection.",
  // The migration's cursor.
  "migrate.",
  // Reactors' cursors (brain's reactors.ts).
  "reactor.",
  // What waits to notify the user (notify.ts): its news says itself where it came from.
  "notify.",
  // Where extensions run (`spur.` before extensions were renamed).
  "machine.",
  "extension.",
  "spur.",
  // A script's set, start and retirement: its own records say themselves.
  "script.",
  // A GitHub run's end (runs.ts): what waits on it hears it.
  "run.ended",
  // Files shared into a draft on a Mac: they say themselves once the message is sent.
  "draft.",
  // Switch's own state, read where it's kept: a credential used, an account's windows, the models
  // there are, a machine's loops, a client's frame times, the gateway's spend.
  "credential.seen",
  "account.state",
  "model.catalog",
  "host.loops",
  "client.perf",
  "gateway.spent",
]

/**
 * A machine's readings, with or without a stream: state its alarms, presence and health read as it
 * comes, never news of a space (triage's `STATE`). Dec 20-29, with the state above, these were a
 * third of what the tagger asked the decision model about. A job's progress and its milestones too: its
 * card shows one, and the work that set a watch hears the other; its outcome is an event of its own.
 */
const READINGS = [".vitals", ".attention", "_progress", ".milestone"]

const unsaid = (type: string) =>
  SILENT.some((p) => type.startsWith(p)) || READINGS.some((suffix) => type.endsWith(suffix))

/** A script's record (scripts.ts): in the space that set the script. */
const scriptLine = (e: StoredEvent): Line | null => {
  if (e.source !== "script" || !isJson(e.payload) || typeof e.payload.space !== "string") {
    return null
  }
  const data = e.payload.data === undefined ? "" : ` ${clip(JSON.stringify(e.payload.data), 400)}`
  return {
    text: `${e.type} from script ${String(e.payload.script)}${data}`,
    home: SpaceId.make(e.payload.space),
  }
}

/**
 * An extension's event: its health has no line, nor its wake (a turn of its own), nor one about a
 * side thread of its own (its `side`: the thread's record says it), nor a reaction to a message (it
 * shows on the message); a message or a record says itself.
 */
const extensionLine = (e: StoredEvent): Line | null | undefined => {
  if (
    isJson(e.payload) &&
    typeof e.payload.side === "string" &&
    sideOfThread(e.payload.side)?.app === e.source
  ) {
    return null
  }
  // An extension's own health isn't about any space: its vitals, and its heartbeat with or without
  // a stream (the senses watch reads those).
  if (
    e.type.endsWith(".heartbeat") ||
    isWake(e) ||
    reactionOf(e.payload) !== null ||
    (isJson(e.payload) &&
      typeof e.payload.stream === "string" &&
      e.payload.stream.startsWith("vitals/"))
  ) {
    return null
  }
  // A message: who, on what, what they said; its conversation is a reliable link.
  const m = messageOf(e.type, e.payload, e.time)
  if (m !== null) {
    const who = m.sender.me === true ? "Me" : (m.sender.name ?? m.sender.handle)
    const words = m.subject === undefined || m.subject === "" ? m.text : `${m.subject}: ${m.text}`
    return {
      text: `${who} (${m.channel}): ${clip(words, 400)}`,
      conversation: m.conversation,
      links: [m.conversation],
    }
  }
  return recordLine(e) ?? undefined
}

/** A shimmed record says itself in its summary, about its entity. */
export const recordLine = (e: StoredEvent): Line | null => {
  const data = isJson(e.payload) && isJson(e.payload.data) ? e.payload.data : null
  if (data === null || typeof data.summary !== "string") {
    return null
  }
  const text = `${e.type}: ${clip(data.summary, 400)}`
  return typeof data.entity === "string" ? { text, entity: data.entity } : { text }
}

/**
 * What a message replies to, as its line says it: words it quotes, messages whole by an excerpt, and
 * items it's on, each with the user's reply to it when it has one.
 */
const position = (r: object) => ("at" in r && typeof r.at === "number" ? r.at : -1)
const repliedOn = (posted: typeof MessagePosted.payload.Type) => {
  const refs = (posted.replyTo ?? []).toSorted((a, b) => position(a) - position(b))
  const quoted = refs.map((r) => {
    const on =
      r.kind === "ask"
        ? `on item ${r.id}`
        : `replying to ${r.kind === "quote" ? `"${clip(r.text, 200)}" in message ${String(r.seq)}` : `message ${String(r.seq)}: "${clip(r.text, 200)}"`}`
    const anchor = [
      "parent" in r && r.parent ? "parent" : "",
      position(r) >= 0 ? `at UTF16 ${String(position(r))}` : "",
      "revision" in r && typeof r.revision === "number" ? `as of ${String(r.revision)}` : "",
    ]
      .filter(Boolean)
      .join(" ")
    const reply = (r.reply ?? "").trim()
    return ` (${[anchor, on].filter(Boolean).join(" ")}${reply ? `: ${JSON.stringify(clip(reply, 400))}` : ""})`
  })
  const older =
    posted.item === undefined || refs.some((r) => r.kind === "ask")
      ? ""
      : ` (on item ${posted.item})`
  return [...quoted, older].join("")
}

/** The user's unsend takes their words back; yours is your own call, known already. */
const unsentLine = (e: StoredEvent): Line | null => {
  const u = Option.getOrNull(decodeUnsent(e.payload))
  return u === null || e.source === "agent"
    ? null
    : {
        text: `User unsent their message ${u.seq}: take it back as never said`,
        conversation: u.space,
        home: u.space,
      }
}

/** What an event says, for the tagger and for context. */
/** The user's tapback, as a turn reads it: on the message, on words of it, or on one of its files. */
const reactedText = (seq: number, reaction: string, words?: string, file?: number) => {
  if (file !== undefined) {
    return `User reacted ${reaction} to file ${file} of message ${seq}`
  }
  if (words === undefined) {
    return `User reacted ${reaction} to message ${seq}`
  }
  return `User reacted ${reaction} to these words of message ${seq}: "${clip(words, 200)}"`
}

export const line = (e: StoredEvent): Line | null => {
  // A space's master thread is tagged with its space on opening: the UI's link from thread to space.
  if (e.type === ThreadOpened.type) {
    const opened = Option.getOrNull(decodeOpened(e.payload))
    const space = opened === null ? null : homeOf(opened.thread)
    return opened === null || space === null
      ? null
      : { text: `Opened ${opened.title}`, home: space }
  }
  const fromScript = scriptLine(e)
  if (fromScript !== null) {
    return fromScript
  }
  if (unsaid(e.type)) {
    return null
  }
  // The user's tapback says itself, and the words it's on when it's on some; yours, or one taken
  // back, has no line.
  if (e.type === MessageReacted.type) {
    const r = Option.getOrNull(decodeReacted(e.payload))
    return r === null || r.reaction === null || e.source === "agent"
      ? null
      : {
          text: reactedText(r.seq, r.reaction, r.quote?.text, r.file),
          conversation: r.space,
          home: r.space,
        }
  }
  if (e.type === MessageUnsent.type) {
    return unsentLine(e)
  }
  const posted = e.type === MessagePosted.type ? Option.getOrNull(decodePosted(e.payload)) : null
  if (posted !== null) {
    const who = saidBy({ source: e.source, from: posted.from }, "Switch", "User")
    const { widget } = posted
    const said = widget
      ? `[widget ${widget.app}/${widget.name} ${JSON.stringify(widget.input ?? {})}]`
      : posted.text
    // Several files numbered, as a reaction to one names it.
    const all = posted.attachments ?? []
    const files = all
      .map((f, i) => (all.length > 1 ? ` [${i}: ${f.name}]` : ` [${f.name}]`))
      .join("")
    const on = repliedOn(posted)
    return {
      text: `${who}${on}: ${said}${files}`,
      conversation: posted.space,
      home: posted.space,
    }
  }
  const said = extensionLine(e)
  if (said !== undefined) {
    return said
  }
  const text = `${e.type} ${JSON.stringify(e.payload)}`
  return e.type.startsWith("ui.") ? { text, fast: true } : { text }
}

interface Row {
  readonly seq: number
  readonly id: EventId
  readonly time: number
  readonly type: string
  readonly v: number
  readonly source: string
  readonly payload: string
  readonly home: SpaceId
}

const parse: (json: string) => unknown = JSON.parse
const stored = (r: Row): StoredEvent => ({ ...r, payload: parse(r.payload) })

/**
 * What an event says now: a message as it stands, in its latest words once edited, or only that
 * it was unsent (taken back, never read as said).
 */
const standing = (db: Database) => {
  const get = db.query<{ text: string; unsent: number }, [number]>(
    `SELECT text, EXISTS (SELECT 1 FROM message_unsends u WHERE u.seq = m.seq) AS unsent
     FROM messages m WHERE seq = ?`,
  )
  const fileName = db.query<{ name: string | null }, [number, number]>(
    "SELECT json_extract(attachments, '$[' || ? || '].name') AS name FROM messages WHERE seq = ?",
  )
  return (e: StoredEvent): Line | null => {
    const l = line(e)
    // A reaction to a file names it, as the message holds it now.
    const reacted =
      e.type === MessageReacted.type ? Option.getOrNull(decodeReacted(e.payload)) : null
    if (l !== null && reacted?.file !== undefined) {
      const name = fileName.get(reacted.file, reacted.seq)?.name ?? null
      return name === null ? l : { ...l, text: `${l.text} (${name})` }
    }
    const now = l !== null && e.type === MessagePosted.type ? get.get(e.seq) : null
    if (l === null || now === null || !isJson(e.payload)) {
      return l
    }
    if (now.unsent === 1) {
      const who = saidBy({ source: e.source }, "Switch", "User")
      return { ...l, text: `${who} unsent message ${String(e.seq)} (taken back)` }
    }
    return now.text === e.payload.text
      ? l
      : line({ ...e, payload: { ...e.payload, text: now.text } })
  }
}

const hhmm = (t: number) =>
  new Date(t).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

/** `chat`: the space's own messages are kept, for a side thread, whose conversation they aren't. */
const since = (db: Database, space: SpaceId, after: number, chat: boolean) =>
  db
    .query<Row, [string, number]>(
      `SELECT e.*, t.home FROM tags t JOIN events e ON e.seq = t.seq
       WHERE t.seq > ?2 AND (t.home = ?1 OR t.seq IN (SELECT seq FROM mentions WHERE space = ?1))
         AND NOT ${removedFrom("t.seq", "?1")}
       ORDER BY t.seq DESC LIMIT 12`,
    )
    .all(space, after)
    .toReversed()
    .map(stored)
    // The user's messages here, or split off to here, are turns already; replies are in the conversation.
    .filter((e) => !e.type.startsWith("thread."))
    .filter(
      (e) =>
        chat ||
        !(
          e.type === MessagePosted.type &&
          (e.source !== "agent" || Option.getOrNull(decodePosted(e.payload))?.space === space)
        ),
    )

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu

/** Who new events are from or about, as Contacts knows them: a message's sender, an address an event names. */
const involved = (db: Database, events: readonly StoredEvent[]) => {
  const found = new Map<string, Person>()
  const add = (who: string) => {
    const people = peopleFor(db, who)
    const [p] = people
    if (people.length === 1 && p !== undefined) {
      found.set(p.id, p)
    }
  }
  for (const e of events.toReversed()) {
    if (found.size >= 6) {
      break
    }
    const m = messageOf(e.type, e.payload, e.time)
    if (m === null) {
      for (const email of (JSON.stringify(e.payload).match(EMAIL) ?? []).slice(0, 10)) {
        add(email)
      }
    } else if (m.sender.me !== true && m.sender.agent !== true) {
      add(m.sender.person ?? m.sender.handle)
    }
  }
  return [...found.values()]
}

const dated = (t: number) =>
  new Date(t).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })

/** What the people new events are from or about said lately, on every channel, newest first. */
const lately = (db: Database, events: readonly StoredEvent[]) => {
  const people = involved(db, events)
  if (people.length === 0) {
    return []
  }
  const rows = messagesIn(db)
  const own = mine(rows)
  return people
    .filter((p) => !p.keys.some((k) => own.has(k)))
    .slice(0, 3)
    .map((p) => {
      const said = saidWith(db, rows, p, 5).map((m) => {
        const who = m.sender.me === true ? "Me" : (m.sender.name ?? m.sender.handle)
        const words =
          m.subject === undefined || m.subject === "" ? m.text : `${m.subject}: ${m.text}`
        return `- ${dated(m.at)} ${m.channel}, ${who}: ${clip(words, 160)}`
      })
      const handles = p.handles.slice(0, 6).join(", ")
      return `Latest with ${p.name}${handles === "" ? "" : ` (${handles})`} on every channel, newest first:\n${said.length > 0 ? said.join("\n") : "- nothing"}`
    })
}

const nowLine = (now: number) => {
  const when = new Date(now).toLocaleString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  })
  return `Now: ${when}`
}

const describe = (s: Space, all: readonly Space[]) => {
  const parent = all.find((p) => p.id === s.parent)
  const where = parent === undefined || parent.id === HOME ? "" : ` (inside ${parent.name})`
  return `${s.name}${where}${s.about === "" ? "" : `: ${s.about}`}`
}

const SIX_HOURS = 6 * 3600 * 1000

/** What a thread runs on, and the profile's other roles: the model's knowledge of itself. */
const selfOf = (t: Thread, profile: Profile) => {
  const { provider, id } = route(t.model, profile)
  const r = profile.roles
  return `You: ${id} on the ${provider} subscription (${t.model}), running on ${hostname()}. Triage ${r.triage.id}, gates ${r.gate.id}, decisions ${r.decision.id}.`
}

/**
 * What was last said in a space's conversation before the message a turn answers (`text`; `before`,
 * its seq, when it's known): always in the delta, last and nearest the message. A long session buries
 * it, and a wake's turn in between (words the user never saw) or Elsewhere's lines must never stand
 * in for it. Dec 1, a shop space: "why so long ?" was answered about a wake's unsent words, and "where are
 * the diagrams from before" about another space's diagrams listed in Elsewhere.
 */
export const lastSaid = (
  db: Database,
  o: {
    readonly space: SpaceId
    readonly thread: ThreadId
    readonly text: string
    readonly before?: number
  },
) => {
  const last = lastMessages(db, o.space, {
    limit: 4,
    answering: o.text,
    ...(o.before === undefined ? {} : { before: o.before }),
  })
  const from = last.at(-1)?.seq
  if (from === undefined) {
    return ""
  }
  // This thread's turns since: none said a word here, so what they wrote (a wake's last text, in
  // the session as if it were a reply) the user never saw.
  // turn_words records every start as user, including wakes. Injections are steer or wake.
  const silent =
    db
      .query<{ n: number }, [number, number, string]>(
        "SELECT count(*) AS n FROM turn_words WHERE kind = 'user' AND seq > ? AND seq < ? AND thread = ?",
      )
      .get(from, o.before ?? Number.MAX_SAFE_INTEGER, o.thread)?.n ?? 0
  return [
    "Last said in this conversation, as the user saw it, oldest first (only these were posted; the message below follows them, about this space's work):",
    ...last.map((m) => `- ${saidBy(m, "Switch", "User")}: ${clip(m.text, 600)}`),
    silent > 0
      ? `(Your ${silent === 1 ? "turn" : `${String(silent)} turns`} since posted nothing: what you wrote there was private, the user saw none of it.)`
      : "",
  ]
    .filter((l) => l !== "")
    .join("\n")
}

/** What `delta` reads of the brain: a thread's view of its space, from `after`. */
interface DeltaInput {
  readonly space: SpaceId
  readonly thread: ThreadId
  readonly seen: number
  readonly after: number
  /** Triage's lines for the space since `after`, when it noted them; else the events' own. */
  readonly noted: string | null
  readonly recall: string
  readonly now: number
  /** The words the turn answers: "" for a turn nothing said started. */
  readonly text: string
}

/** The message before a turn in a space's thread: what changed here and elsewhere, and now. */
const childRead = defineRead(
  "core/context/children",
  (db, thread: ThreadId, text: string) => liveWork(db, thread, text).join("\n"),
  { urgent: "heavy" },
)
const messageState = (db: Database, space: SpaceId, text: string, now: number, side: boolean) => {
  const sender = side || !text ? undefined : lastMessages(db, space, { limit: 1 }).at(-1)
  const origin =
    sender && sender.source !== "agent" && sender.source !== "peer" && text.includes(sender.text)
      ? sender.source
      : ""
  const incoming =
    origin && sender
      ? db.query<Row, [number]>("SELECT * FROM events WHERE seq=?").get(sender.seq)
      : null
  const posted = incoming ? Option.getOrNull(decodePosted(stored(incoming).payload)) : null
  const meta = posted?.origin
  const phone = origin === "iphone"
  const current = () => {
    if (!meta || !incoming || now - incoming.time >= 300_000) {
      return null
    }
    return phone ? phoneFix(db, meta.machine, now) : meta
  }
  const fix = current()
  const place =
    fix?.latitude !== undefined && fix.longitude !== undefined
      ? ` near ${fix.latitude.toFixed(2)}, ${fix.longitude.toFixed(2)}`
      : ""
  const refs = posted ? repliedOn(posted) : ""
  const device = meta && !phone ? ` ${clip(meta.machine, 48)}` : ""
  return { refs, device: origin ? `Sent from ${origin}${device}${place}` : "" }
}

const deltaRead = defineRead(
  "core/context/delta",
  (db, { space, thread, seen, after, noted, recall, now, text }: DeltaInput) => {
    const side = spaceOf(thread) === null
    const fresh = since(db, space, after, side)
    const said = standing(db)
    const raw = () =>
      fresh.map((e) => {
        const l = said(e)?.text ?? e.type
        return `- ${hhmm(e.time)} ${clip(l, 160)}`
      })
    const here = noted === null ? raw() : noted.split("\n").filter((l) => l !== "")
    const get = db.query<Row, [number]>(
      "SELECT e.*, t.home FROM events e JOIN tags t ON t.seq = e.seq WHERE e.seq = ?",
    )
    const other = /\b(?:elsewhere|across spaces|other spaces|switchboard:\/\/space)\b/iu.test(text)
      ? elsewhere(db, {
          space,
          after,
          names: new Map(allSpaces(db).map((s) => [s.id, s.name])),
          now,
          lineOf: (seq) => {
            const r = get.get(seq)
            return r ? (said(stored(r))?.text ?? r.type) : ""
          },
        })
      : []
    // A space's own turns see what was asked in its side threads; a side thread sees the others.
    const asides = sideLines(db, space, after, thread)
    // What a message here follows, always, last and nearest it.
    const last = text === "" ? "" : lastSaid(db, { space, thread, text })
    const { refs, device } = messageState(db, space, text, now, side)
    const flight = liveWork(db, thread, `${refs} ${text} ${last}`)
    const parts = [
      // Other spaces first, farthest from the message: never what a message here is about.
      other.length > 0
        ? `Elsewhere: other spaces' conversations, for awareness only. A message in this space is never about these unless it names that space; what it refers to is here (Last said, then this space's history).\n${other.join("\n")}`
        : "",
      here.length > 0 ? `In this space:\n${here.join("\n")}` : "",
      asides.length > 0
        ? `Side threads here (asked in an extension, not in this chat; history_search finds them):\n${asides.join("\n")}`
        : "",
      ...lately(db, fresh),
      surprisesFor(db, space, thread, seen),
      openHere(db, space, thread, now),
      flight.length > 0 ? `Live records:\n${flight.join("\n")}` : "",
      recall === "" ? "" : `Recall:\n${recall}`,
      device,
      device ? attended(db, now) : "",
      /\b(?:health|offline|pressure|capacity)\b/iu.test(text) ? healthLine(db, now) : "",
      nowLine(now),
      last,
    ]
    return parts.filter((p) => p !== "").join("\n\n")
  },
  { urgent: "heavy" },
)

/** A task whose feed is on is told so, and how it's kept. */
export const UPDATES =
  "Your updates are on: your page keeps a feed of them. Post one with autonomy_update at each real milestone (a model drawn, a render checked, a print started, a build through), never every step: one plain sentence of what you did, and a picture whenever there is one (a render, a screenshot, a camera frame)."

/**
 * How a task's news reaches the user: its report, never say (autonomy's `unheard`). Dec 3: tasks
 * woken by their own watches (a print done, a render through) sent it with say, refused each time.
 */
const TASK =
  "Never end done with what you were asked for undone (stopped early, refused, cut off, a next step left): first mark yourself with task_block (your own task id) and what is left, so your parent sees it unfinished and takes it over. Your report reaches the user: your last words each turn, this one or one a watch of yours wakes, go to whoever started you, who tells them; files by their paths. say only answers words the user sends you here: news, results and pictures go in your report, and what needs their hands in an item.\n\nWhen your work splits into independent items (cards, repos, sites, parts, machines), never walk them one at a time: take a quick pass to sort them, then fan them out to parallel subagents (Agent) in one message, one item or a small batch each, each with a browser session of its own (browser_act's `session`) if it browses. Each reports what it found and what it would do; the committal calls and the user's items (close, revise, put up, send, buy) stay with you, made the moment each report lands, not saved for the end.\n\nA change to Switch itself lands on main of its one repository, on GitHub, by `scripts/land.sh` (the switch skill), whose checks gate it; the core's machine deploys main as it moves."

const updatesOnRead = defineRead("core/context/updates-on", updatesOn, { urgent: true })

/** Where a first look starts: the event six hours before `now`. */
const firstLookRead = defineRead(
  "core/context/first-look",
  (db, now: number) => seqAt(db, now - SIX_HOURS) - 1,
  { urgent: true },
)
/** Every space. */
const spacesRead = defineRead("core/context/spaces", allSpaces, { urgent: true })
/** Who the user is. */
const userRead = defineRead("core/context/user", userOf, { urgent: true })

/** How long a turn waits on recall's model calls before it starts without them (preread.ts: 6 s). */
const MODEL_WAIT = "6 seconds" as const
/** What was recalled ahead of a message is its turn's only this long: the same words later ask again. */
const AHEAD_MS = 60_000

/** What `effect` gives within `wait`, else `fallback`: a turn's start never waits longer on a model. */
export const soon = <A, B, E, R>(
  effect: Effect.Effect<A, E, R>,
  wait: Duration.Input,
  fallback: B,
) =>
  effect.pipe(
    Effect.timeoutOption(wait),
    Effect.map((r): A | B => (Option.isSome(r) ? r.value : fallback)),
  )

type Recall = (space: SpaceId, text: string, step?: Step) => Effect.Effect<string>

/** Whether a message has words enough to recall by. */
const recalls = (text: string) => text.trim().length >= 12

/**
 * Recall asks two models one after the other (about 0.8 s, longer when the gateway is slow): it
 * starts as a message arrives, beside the effort's pick and the process's launch, and the turn
 * those words start takes it up. Any other words are recalled on their own.
 */
export const earlyRecall = (recall: Recall) => {
  const started = new Map<
    ThreadId,
    {
      readonly text: string
      readonly at: number
      readonly fiber: Fiber.Fiber<string>
      readonly steps: ReadonlyMap<string, number>
    }
  >()
  const start = (thread: ThreadId, space: SpaceId, text: string) =>
    Effect.gen(function* starting() {
      const before = started.get(thread)
      const steps = new Map<string, number>()
      const fiber = yield* Effect.forkDetach(
        recall(space, text.trim(), (name, ms) => {
          steps.set(name, ms)
        }),
      )
      started.set(thread, { text: text.trim(), at: Date.now(), fiber, steps })
      if (before) {
        yield* Fiber.interrupt(before.fiber)
      }
    })
  const take: (thread: ThreadId, ...asked: Parameters<Recall>) => Effect.Effect<string> = (
    thread,
    space,
    text,
    step,
  ) =>
    Effect.suspend(() => {
      const one = started.get(thread)
      started.delete(thread)
      if (one === undefined) {
        return recall(space, text, step)
      }
      if (one.text !== text.trim() || Date.now() - one.at >= AHEAD_MS) {
        return Effect.andThen(Fiber.interrupt(one.fiber), recall(space, text, step))
      }
      return Fiber.join(one.fiber).pipe(
        Effect.onInterrupt(() => Fiber.interrupt(one.fiber)),
        Effect.ensuring(
          Effect.sync(() => {
            for (const [name, ms] of one.steps) {
              step?.(name, ms)
            }
          }),
        ),
      )
    })
  return { start, take }
}

/** `profile` is the one in use now. */
export const makeContext = (
  profile: Effect.Effect<Profile>,
  modelWait: Duration.Input = MODEL_WAIT,
) =>
  Effect.gen(function* making() {
    const brain = yield* Brain
    const memory = yield* Memory
    const triage = yield* Triage

    /** After identity in the system prompt: who the user is, the space and its core memory. */
    const stable = (t: Thread) =>
      Effect.gen(function* stabling() {
        const space = homeOf(t.thread)
        if (space === null) {
          // A task told only it orchestrates handed its whole job to one child, hop after hop.
          if (t.parent === null) {
            return ""
          }
          const updates = (yield* brain.read(updatesOnRead, t.thread)) ? ` ${UPDATES}` : ""
          return `You are a task (${t.thread}), started by ${t.parent}. ${TASK}${updates}`
        }
        const spaces = yield* brain.read(spacesRead)
        const s = spaces.find((x) => x.id === space)
        const core = (yield* memory.core(space)).trim()
        const u = yield* brain.read(userRead)
        const who = [u?.name ?? "", u?.about ?? ""].filter((x) => x.trim() !== "").join(". ")
        return [
          selfOf(t, yield* profile),
          who === "" ? "" : `User: ${who}`,
          s === undefined ? "" : `Space: ${describe(s, spaces)} (id ${s.id})`,
          core === "" ? "" : `<memory>\n${core}\n</memory>`,
          sideStable(t.thread),
        ]
          .filter((x) => x !== "")
          .join("\n\n")
      })

    const early = earlyRecall((space, text, step) =>
      memory.recall(space, text, step).pipe(Effect.map((r) => r.trim())),
    )
    /** Starts recall for a message as it arrives, for the turn its words start. */
    const ahead = (thread: ThreadId, text: string) =>
      Effect.suspend(() => {
        const space = homeOf(thread)
        return space === null || !recalls(text) ? Effect.void : early.start(thread, space, text)
      })

    /** Before a message in a space's thread or a side thread. Tasks see their references, children and now. */
    const delta = (
      t: Thread,
      text: string,
      options: { readonly steering?: boolean; readonly step?: Step } = {},
    ) =>
      Effect.gen(function* delting() {
        const { steering = false, step } = options
        const space = homeOf(t.thread)
        if (space === null) {
          const children = yield* stepped(step, "children", brain.read(childRead, t.thread, text))
          // A completion has no tools and no use for the time. Every other turn is told it.
          // That alone doesn't stop `date`: Opus 5.6 opens its commands with it (20% of turns, 5.5's
          // 1%) told the time or not, so the system prompt says not to (agent sessions.ts).
          // Last, as in a space's: what follows it is why a wake ran (`reasonOf`).
          return t.permissions.tools.length === 0
            ? children
            : [children, nowLine(Date.now())].filter((x) => x !== "").join("\n\n")
        }
        const now = Date.now()
        // A first look covers the last six hours.
        const after = t.seen > 0 ? t.seen : yield* brain.read(firstLookRead, now)
        // Only recall asks models, and it's cut at `modelWait`: past it, the turn starts without it.
        // Triage's notes are read as they are. Compressing a long run of them started a whole agent
        // session on another machine: 2.3 s of a wake's start at the median, 5.8 s on a busy one.
        const [recall, noted] = yield* Effect.all(
          [
            steering || !recalls(text)
              ? Effect.succeed("")
              : stepped(
                  step,
                  "recall",
                  soon(early.take(t.thread, space, text, step), modelWait, ""),
                ),
            !steering && triage.delta
              ? stepped(step, "notes", triage.delta(space, after)).pipe(Effect.map((r) => r.trim()))
              : Effect.succeed(null),
          ],
          { concurrency: 2 },
        )
        return yield* stepped(
          step,
          "changes",
          brain.read(deltaRead, {
            space,
            thread: t.thread,
            seen: t.seen,
            after,
            noted,
            recall,
            now,
            text,
          }),
        )
      })

    return { stable, delta, ahead }
  })
