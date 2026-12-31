// What an agent is told of the apps' tools without searching for them. Past LISTED_MAX tools only
// search_tools and call_tool are listed, and every session searched for the same few of Switch's own
// first (Dec 21: 1363 searches in 623 turns; half the names it asked for, the thread had asked for
// before, and many weren't a tool's name). Listing those whole costs more than it saves: a turn
// reads its context about 18 times, so a token listed is paid some 3,900 times a day at a cached
// read's tenth, against about 22,000 for a search saved. The 13 most used are 4,067 tokens, 16M a day to
// save 6M. A line each is about 450: 1.8M a day.
import type { Tool } from "@modelcontextprotocol/server"
import { defineEvent, defineRead, seqAt } from "@switch/brain"
import type { QuerySource } from "@switch/brain"
import { Schema } from "effect"

import { isJson } from "switch-ext-kit"

/**
 * Switch's own tools a session calls again and again, each with what its arguments' names don't
 * say. action_item isn't one: its words matter, and it's worth the search.
 */
const COMMON: Readonly<Record<string, string>> = {
  autonomy_expect:
    'be woken to do `what`: once `when`, a brain_query, finds something new ({"from":"events","where":[{"field":"type","op":"==","value":"script.ended"},{"field":"payload.script","op":"==","value":"<name>"}]}); once `item` is answered; or at `by` with its `source`. {id, drop: true} alone cancels one',
  autonomy_wait:
    "hold this turn, at most 4 minutes, until `id` (an expectation or item) closes or `query` (a brain_query, as expect's `when`) finds something new. Never `minutes` alone, and not for your own background command or agent: go on, or end your turn, and its end brings you back",
  autonomy_say: "to the user, `files` by path",
  autonomy_nothing: "end the turn with nothing for the user",
  autonomy_close_item: "take an item out of the user's queue",
  autonomy_update: "a post on a task's page, when its updates are on",
  brain_react: "a tapback on the user's latest message, or `emoji`",
  brain_query:
    "`where` as in expect (op ==, !=, >, >=, <, <=, contains, startsWith, in, exists); `since` minutes back; `latest` a field, to keep each value's newest row (rows come newest first without it). `from`, with its only columns:",
  history_search: "this work's earlier exchanges",
  history_read: "one of them whole",
  scripts_set:
    "run `run` (sh) outside the turn; its end is the event script.ended, `switch event <type> [json]` in it fires one",
  scripts_list: "with `name`, its output",
  scripts_retire: "stop one",
  skills_read: "",
}

/**
 * The sources agents query most: brain_query's line lists their columns, from the sources
 * themselves. Named without them, columns were guessed (Dec 23: 86 of 173 failed calls in two
 * days), as an agent told not to search for the tool never saw its description. About 400 tokens.
 */
const QUERIED = [
  "events",
  "work",
  "expectations",
  "items",
  "messages",
  "scripts",
  "memories",
  "spaces",
  "errors",
]

/** A source as brain_query's line lists it: its columns, but the row number that only orders it. */
const columnsLine = (s: QuerySource) =>
  `${s.name} [${s.columns.filter((c) => c !== "n").join(", ")}]${s.name === "events" ? " (needs a type, seq, id, time or since)" : ""}`

/** The orchestration server's tools, which agents look for among the apps' (core's `switch` MCP). */
const OWN = new Set([
  "delegate_task",
  "task_block",
  "task_cancel",
  "task_stage",
  "task_status",
  "task_steer",
])

/**
 * Arguments of which a call needs one, which a schema's `required` can't say. Listed as left out at
 * will, autonomy_wait's were: 33 calls in four days gave minutes alone (Dec 24).
 */
const ONE_OF: Readonly<Record<string, readonly string[]>> = { autonomy_wait: ["id", "query"] }

/**
 * Arguments a tool's main call needs that its schema leaves optional for another: a drop by id needs
 * neither, but setting an expectation does.
 */
const MAINLY: Readonly<Record<string, readonly string[]>> = { autonomy_expect: ["space", "what"] }

/** An argument by name, with its choices when they're few. */
const argument = (name: string, schema: unknown, needed: boolean) => {
  const choices = isJson(schema) && Array.isArray(schema.enum) ? schema.enum : []
  const of = choices.length > 0 && choices.length <= 4 ? `: ${choices.join("|")}` : ""
  return `${name}${needed ? "" : "?"}${of}`
}

/** A tool as a call of it reads: its arguments, the needed ones first. */
export const signature = (t: Tool) => {
  const needed = new Set([...(t.inputSchema.required ?? []), ...(MAINLY[t.name] ?? [])])
  const either = ONE_OF[t.name] ?? []
  const all = Object.entries(t.inputSchema.properties ?? {}).filter(
    ([n]) => n !== "bypass" && !either.includes(n),
  )
  const args = [...all.filter(([n]) => needed.has(n)), ...all.filter(([n]) => !needed.has(n))]
  const said = args.map(([n, s]) => argument(n, s, needed.has(n)))
  return `${t.name}(${[...(either.length > 0 ? [either.join(" | ")] : []), ...said].join(", ")})`
}

/** The common tools among `tools`, a line each, for call_tool's description. */
export const commonLines = (tools: readonly Tool[], sources: readonly QuerySource[]) => {
  const by = new Map(tools.map((t) => [t.name, t]))
  const columns = QUERIED.flatMap((name) => sources.find((s) => s.name === name) ?? [])
    .map(columnsLine)
    .join("; ")
  return Object.entries(COMMON).flatMap(([name, what]) => {
    const t = by.get(name)
    if (t === undefined) {
      return []
    }
    const more = name === "brain_query" ? ` ${columns}` : ""
    return [`- ${signature(t)}${what === "" ? "" : `: ${what}${more}`}`]
  })
}

const WEEK = 7 * 24 * 3600 * 1000
/** When the week `now` is in began. */
export const weekOf = (now: number) => Math.floor(now / WEEK) * WEEK
/** How many of the most called tools are listed besides the common ones: past these, few searches go. */
const OFTEN_MAX = 12
/** A tool whose definition is longer (characters) has rules a line would leave out: it's searched for. */
const BRIEF_MAX = 4000
/** How much of a tool's first sentence its line says. */
const GIST_MAX = 80

/**
 * The most called tools for the week that began at `week`: counted once, as reading a week's calls
 * took 11 s of a core's first seconds (Dec 31).
 */
export const ToolsRanked = defineEvent(
  "gateway.tools_ranked",
  1,
  Schema.Struct({ week: Schema.Number, names: Schema.Array(Schema.String) }),
)
export const listingConfig = { events: [ToolsRanked], projections: [], commands: [] }

/** The latest `ToolsRanked`; null before the first. */
export const rankedRead = defineRead("gateway/listing/ranked", (db) => {
  const row = db
    .query<{ payload: string }, []>(
      "SELECT payload FROM events WHERE type = 'gateway.tools_ranked' ORDER BY seq DESC LIMIT 1",
    )
    .get()
  return row === null
    ? null
    : Schema.decodeUnknownSync(ToolsRanked.payload)(JSON.parse(row.payload))
})

/** How many are kept: more than are listed, as some have gone or are too long for a line. */
const RANKED_MAX = 60

/**
 * The apps' tools the most threads called through call_tool in the week before `week`, most
 * first. The same all week, whenever the core starts: a list that moved would have every session
 * resumed write its whole context to the prompt cache again.
 */
export const mostCalledRead = defineRead(
  "gateway/listing/most-called",
  (db, week: number): readonly string[] =>
    db
      .query<{ name: string }, [number, number, number]>(
        `SELECT json_extract(payload, '$.input.name') AS name FROM events
         WHERE type = 'turn.tool' AND seq >= ? AND seq < ?
           AND json_extract(payload, '$.name') = 'mcp__apps__call_tool' AND name IS NOT NULL
         GROUP BY name ORDER BY count(DISTINCT json_extract(payload, '$.thread')) DESC, name LIMIT ?`,
      )
      .all(seqAt(db, week - WEEK), seqAt(db, week), RANKED_MAX)
      .map((r) => r.name),
)

const NOISE = new Set(["$schema", "_meta", "annotations"])

/**
 * A tool as it's told in answer to a search: its definition without what only a client reads (7% of
 * it; a search's answer is read again with every step after it).
 */
export const definition = (t: Tool) =>
  JSON.stringify(t, (key, value: unknown) =>
    NOISE.has(key) || (key === "additionalProperties" && value === true) ? undefined : value,
  )

/** A tool in a line: its call and its description's first sentence. */
export const gistLine = (t: Tool) => {
  const [first = ""] = (t.description ?? "").trim().split(/(?<=\.)\s|\n\n/u)
  const said = first.replaceAll(/\s+/gu, " ")
  const gist = said.length > GIST_MAX ? `${said.slice(0, GIST_MAX)}…` : said
  return `- ${signature(t)}${gist === "" ? "" : `: ${gist}`}`
}

/**
 * A line each for the tools of `names` (`mostCalledRead`), but the common ones and those a line
 * can't stand for. Dec 30, of 468 searches in 206 sessions: 12 lines of 80 characters are some 620
 * tokens, 1.2M a day as input tokens, and spare 88 searches, 1.5M; 16, or 160 characters, cost
 * about what they spare or more.
 */
export const oftenLines = (names: readonly string[], find: (name: string) => Tool | undefined) =>
  names
    .filter((n) => !(n in COMMON))
    .flatMap((n) => find(n) ?? [])
    .filter((t) => definition(t).length <= BRIEF_MAX)
    .slice(0, OFTEN_MAX)
    .map(gistLine)

/**
 * The tool a name that's none means: its own name without its app or with another's (`expect`,
 * `brain_history_search`), when only one fits. Said to the agent, never called for it: what's asked
 * before a call (the guard, memories tied to a tool) goes by the name it was called by.
 */
export const near = (tools: readonly Tool[], asked: string) => {
  const name = asked.replace(/^mcp__\w+?__/u, "")
  const rest = name.slice(name.indexOf("_") + 1)
  const fits = [
    tools.filter((t) => t.name === name),
    tools.filter((t) => t.name === rest),
    tools.filter((t) => t.name.endsWith(`_${name}`)),
    tools.filter((t) => t.name.endsWith(`_${rest}`)),
  ].find((f) => f.length > 0)
  return fits?.length === 1 ? (fits[0] ?? null) : null
}

/** That a name is one of the session's own tools, not an app's; null when it isn't. */
export const ownTool = (asked: string) => {
  const name = [...OWN].find((n) => asked === n || asked.endsWith(`_${n}`))
  return name === undefined
    ? null
    : `${name} isn't an app's tool: call mcp__switch__${name} itself, not through call_tool. If you haven't it, this work may not delegate`
}

/** What a call of no tool is told: the one it meant, whole, so the next call needs no search. */
export const noTool = (tools: readonly Tool[], asked: string) => {
  const own = ownTool(asked)
  if (own !== null) {
    return own
  }
  const meant = near(tools, asked)
  return meant === null
    ? `No tool ${asked}`
    : `No tool ${asked}; it's ${meant.name}: ${definition(meant)}`
}
