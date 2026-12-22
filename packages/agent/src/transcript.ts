// Compaction and fresh starts: a Claude Code session file written from the brain's record,
// never a summary. The newest exchanges that fit a budget stay verbatim; tool I/O and deltas only
// in the last few, an older wake only why it ran. The rest stays in the brain, found with the
// history tools (core/src/find.ts). Every provider's rebuild reads this.
// The format is Claude Code's own and undocumented; minimal entries are enough (measured).
import type { Item } from "./events.ts"

export interface Block {
  readonly type: string
  readonly [key: string]: unknown
}

export interface Message {
  readonly role: "user" | "assistant"
  readonly content: Block[]
}

/** A tool id as the API takes it, the same for a call and its result: other characters become _. */
const apiId = (id: string) => id.replaceAll(/[^a-zA-Z0-9_-]/gu, "_")

type UserItem = Extract<Item, { kind: "user" }>

// Why a wake ran. A turn recorded before `wake` has it after its delta's "Now:" line, the brain's
// state before it; a delta with no such line is all reason.
export const reasonOf = (r: Pick<UserItem, "delta" | "wake">) => {
  if (r.wake !== undefined) {
    return r.wake
  }
  const inside = r.delta
    .replace(/^<brain-delta[^>]*>\n?/u, "")
    .replace(/\n?<\/brain-delta>\s*$/u, "")
  const lines = inside.split("\n")
  const now = lines.findIndex((l) => l.startsWith("Now: "))
  return (now === -1 ? inside : lines.slice(now + 1).join("\n")).trim()
}

// An old wake with no words of the user's keeps why it ran, not the brain's state then: that was
// most of a long space's record (the busiest one's, Nov 23: 1.16M of 1.64M characters).
const userText = (r: UserItem, full: boolean) => {
  if (full) {
    return r.delta === "" ? r.text : `${r.delta}\n\n${r.text}`.trim()
  }
  if (r.text !== "") {
    return r.text
  }
  const reason = reasonOf(r)
  return reason === "" ? "" : `<brain-delta>\n${reason}\n</brain-delta>`
}

// About this many characters a token, on the low side so a budget isn't overrun.
const CHARS_PER_TOKEN = 3

/** What an item adds to the transcript, in characters. */
const sizeOf = (r: Item, full: boolean) => {
  switch (r.kind) {
    case "user": {
      return userText(r, full).length
    }
    case "steer":
    case "text": {
      return r.text.length
    }
    case "wake": {
      return full ? r.text.length : 0
    }
    case "tool": {
      return full ? JSON.stringify(r.input).length : 0
    }
    case "result": {
      return full ? r.output.length : 0
    }
    default: {
      return r satisfies never
    }
  }
}

/** How many of a thread's rows a rebuild reads at a time, newest first. */
const PAGE = 200

/**
 * The end of a thread's record that `build` keeps any of, read back from its newest row: whole
 * turns, each from its start (its `user` row, always its first), until one doesn't fit `budget`,
 * whether more is before them, and how many `chars` they hold. Reading the whole record for them took a long space's start 2 to
 * 5.7 s (Dec 21: 41,000 rows, 60 MB).
 */
export const recent = (
  page: (before: number, limit: number) => readonly (Item & { readonly seq: number })[],
  options: { readonly full: number; readonly budget: number },
) => {
  const back: (Item & { readonly seq: number })[] = []
  const open = new Map<string, Item[]>()
  const whole = new Set<string>()
  let left = options.budget * CHARS_PER_TOKEN
  let chars = 0
  let before = Number.MAX_SAFE_INTEGER
  let more = false
  while (!more) {
    const rows = page(before, PAGE)
    for (const r of rows) {
      if (more) {
        break
      }
      back.push(r)
      const turn = open.get(r.turn) ?? []
      turn.push(r)
      open.set(r.turn, turn)
      if (r.kind === "user") {
        const full = whole.size < options.full
        const size = turn.reduce((sum, x) => sum + sizeOf(x, full), 0)
        if (whole.size > 0 && size > left) {
          more = true
        } else {
          whole.add(r.turn)
          left -= size
          chars += size
        }
      }
    }
    const last = rows.at(-1)
    if (last === undefined || rows.length < PAGE) {
      break
    }
    before = last.seq
  }
  return { rows: back.toReversed().filter((r) => whole.has(r.turn)), more, chars }
}

/** Characters a token in rebuilt sessions, tool I/O mostly: 1.9 to 2.6, measured on 171 (Dec 21). */
const REBUILT_CHARS_PER_TOKEN = 2.5
/** The share of a session's context a rebuild may come to and still pay (`paysToRebuild`). */
const REBUILT_SHARE = 0.6

/**
 * Whether rebuilding a session whose prompt cache is still warm pays: it writes the whole rebuilt
 * context to the cache (40 times what reading it costs), to read less from then on. The latest
 * exchange is kept whatever its size, so a long turn paused by a deploy came back nearly as big, and
 * its rebuild was only cost: 62 of a day's 171 kept over 60%, $122 written to save $32 (Dec 21).
 */
export const paysToRebuild = (chars: number, context: number) =>
  chars / REBUILT_CHARS_PER_TOKEN < context * REBUILT_SHARE

const field = (v: unknown, key: string): unknown =>
  typeof v === "object" && v !== null && key in v ? Reflect.get(v, key) : undefined

const SAY = "autonomy_say"

/** Before the words of a turn that said nothing: they're the agent's own, never shown. */
export const UNSAID = "(Private, never posted: the user saw none of this.) "

/**
 * The words of the agent's say (autonomy's), the one call whose words reach the user: called by any
 * provider's name for it, or through the apps' `call_tool`. Empty for any other call.
 */
export const sayWords = (name: string, input: unknown) => {
  const proxied = name.endsWith("call_tool")
  const called = proxied ? field(input, "name") : name
  const args = proxied ? field(input, "arguments") : input
  const text = field(args, "text")
  return typeof called === "string" && called.endsWith(SAY) && typeof text === "string"
    ? text.trim()
    : ""
}

/** The turns that posted to the user with say. */
const saidTurns = (rows: readonly Item[]) =>
  new Set(
    rows.filter((r) => r.kind === "tool" && sayWords(r.name, r.input) !== "").map((r) => r.turn),
  )

/** A turn's words, marked private when it posted nothing. */
const privately = (text: string, said: boolean) => (said ? text : `${UNSAID}${text}`)

/**
 * One exchange in plain words, as history_search shows it and history_read with `tools` (each call
 * and result cut short): what the experiment's history tools gave the model (.experiments/context).
 */
export const exchangeText = (rows: readonly Item[], tools: boolean) => {
  const said = rows.some((r) => r.kind === "tool" && sayWords(r.name, r.input) !== "")
  return rows
    .flatMap((r): string[] => {
      switch (r.kind) {
        case "user": {
          if (r.text !== "") {
            return [`User: ${r.text}`]
          }
          const reason = reasonOf(r)
          return reason === "" ? [] : [`Woke: ${reason}`]
        }
        case "steer": {
          return [`User (while working): ${r.text}`]
        }
        case "wake": {
          return tools ? [`Woke (while working): ${r.text}`] : []
        }
        case "text": {
          return [said ? `Switch: ${r.text}` : `Switch (private, never posted): ${r.text}`]
        }
        case "tool": {
          const words = sayWords(r.name, r.input)
          if (words !== "" && !tools) {
            return [`Switch said: ${words}`]
          }
          return tools ? [`Switch called ${r.name} ${JSON.stringify(r.input).slice(0, 400)}`] : []
        }
        case "result": {
          return tools ? [`→ ${r.output.slice(0, 800)}`] : []
        }
        default: {
          return r satisfies never
        }
      }
    })
    .join("\n")
}

/**
 * A session from the end of a thread's record (`recent`). `full` is how many of the last exchanges
 * keep their tool calls, results and deltas; `budget`, the tokens the exchanges kept may take,
 * newest first, the latest always. Unbounded, a long space's record outgrew the compaction
 * threshold: every turn compacted and wrote it all to the prompt cache again.
 */
export const build = (
  { rows, more }: { readonly rows: readonly Item[]; readonly more: boolean },
  options: { readonly full: number },
) => {
  const fullFrom = new Set([...new Set(rows.map((r) => r.turn))].slice(-options.full))
  const tools = new Set<string>()
  const results = new Set<string>()
  for (const r of rows) {
    if (r.kind === "tool") {
      tools.add(r.id)
    }
    if (r.kind === "result") {
      results.add(r.id)
    }
  }

  // A turn that said nothing (a wake that ended on nothing): its words never reached the user, yet
  // as plain text they'd read as its reply, and the next short question as about them (Dec 1, a shop space:
  // "why so long ?" answered about a wake's "the print takes about 40 minutes").
  const said = saidTurns(rows)
  const messages: Message[] = []
  if (more) {
    messages.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "(Earlier exchanges are in the brain, not here: find them with history_search, read one with history_read.)",
        },
      ],
    })
  }
  const push = (role: Message["role"], block: Block) => {
    const last = messages.at(-1)
    if (last?.role === role) {
      // Results must lead the message after their calls; a steer that came meanwhile follows.
      const at = last.content.findIndex((b) => b.type !== "tool_result")
      if (block.type === "tool_result" && at !== -1) {
        last.content.splice(at, 0, block)
      } else {
        last.content.push(block)
      }
    } else {
      messages.push({ role, content: [block] })
    }
  }
  for (const r of rows) {
    const full = fullFrom.has(r.turn)
    switch (r.kind) {
      case "user": {
        const text = userText(r, full)
        if (text !== "") {
          push("user", { type: "text", text })
        }
        break
      }
      case "steer": {
        push("user", { type: "text", text: r.text })
        break
      }
      case "wake": {
        if (full) {
          push("user", { type: "text", text: r.text })
        }
        break
      }
      case "text": {
        push("assistant", { type: "text", text: privately(r.text, said.has(r.turn)) })
        break
      }
      case "tool": {
        // A call cut off before its result would be refused on resume.
        if (full && results.has(r.id)) {
          push("assistant", { type: "tool_use", id: apiId(r.id), name: r.name, input: r.input })
        }
        break
      }
      case "result": {
        if (full && tools.has(r.id)) {
          push("user", {
            type: "tool_result",
            tool_use_id: apiId(r.id),
            content: r.output,
            is_error: r.error,
          })
        }
        break
      }
      default: {
        r satisfies never
      }
    }
  }
  while (messages[0]?.role === "assistant") {
    messages.shift()
  }
  return messages
}

export const toJsonl = (
  messages: readonly Message[],
  options: { readonly session: string; readonly cwd: string; readonly model: string },
) => {
  let parent: string | null = null
  let time = Date.now() - messages.length * 1000
  const lines: string[] = []
  for (const m of messages) {
    const uuid = crypto.randomUUID()
    time += 1000
    const message =
      m.role === "user"
        ? m
        : {
            id: `msg_built_${uuid.slice(0, 8)}`,
            type: "message",
            role: "assistant",
            model: options.model,
            content: m.content,
            stop_reason: m.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          }
    lines.push(
      JSON.stringify({
        parentUuid: parent,
        isSidechain: false,
        userType: "external",
        cwd: options.cwd,
        sessionId: options.session,
        type: m.role,
        message,
        uuid,
        timestamp: new Date(time).toISOString(),
      }),
    )
    parent = uuid
  }
  return `${lines.join("\n")}\n`
}
