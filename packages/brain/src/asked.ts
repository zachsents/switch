// A query as a caller wrote it, read as the one it means before its schema sees it. Dec 23: 173 of
// 3310 brain_query calls in two days failed, 48 of them on a shape with one meaning (`latest: true`,
// `op: "="`, `where: {id: …}`). A shape with more than one, or none here, is refused with the right
// one; an argument no query takes was dropped, so its conditions went unread (`filters`, `sql`).
import type { Tool } from "switch-ext-kit"

import { closest } from "./closest.ts"
import { OPS } from "./query.ts"
import type { QuerySource } from "./query.ts"

type Fields = Readonly<Record<string, unknown>>

const isFields = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** The operators as other query languages write them. */
const SPELLED: Readonly<Record<string, (typeof OPS)[number]>> = {
  "=": "==",
  "===": "==",
  "<>": "!=",
  "!==": "!=",
  eq: "==",
  ne: "!=",
  neq: "!=",
  gt: ">",
  gte: ">=",
  ge: ">=",
  lt: "<",
  lte: "<=",
  le: "<=",
}

const bare = (s: string) => s.toLowerCase().replaceAll(/[\s_-]/gu, "")

const opOf = (said: string) =>
  OPS.find((o) => bare(o) === bare(said)) ?? SPELLED[bare(said)] ?? null

const EXAMPLE = '[{"field": "title", "op": "contains", "value": "lease"}]'

/** What callers call each argument, by the one it is: said in a refusal, never read as it. */
const ARGUMENTS: Readonly<Record<string, readonly string[]>> = {
  where: [
    "filters",
    "filter",
    "conditions",
    "sql",
    "query",
    "q",
    "text",
    "search",
    "type",
    "source",
    "space",
    "after",
  ],
  from: ["table", "kind", "entity", "collection"],
}
/** Arguments that leave the rows right when they're not read: rows come whole, newest first. */
const HARMLESS = new Set(["order", "orderBy", "select"])

/** One condition as its schema takes it; what's wrong with it is added to `wrong`. */
const conditionOf = (at: string, c: unknown, wrong: string[]): unknown => {
  if (!isFields(c)) {
    wrong.push(`${at} is ${JSON.stringify(c)}; a condition is {"field": …, "op": …, "value": …}`)
    return c
  }
  if (typeof c.op !== "string") {
    return c
  }
  const op = opOf(c.op)
  if (op === null) {
    wrong.push(
      `${at}.op ${c.op} isn't one; they are ${OPS.join(", ")} (contains takes a part of the text and startsWith its start, with no wildcards)`,
    )
    return c
  }
  return { ...c, op }
}

/** `{id: "x", title: {contains: "y"}}` as conditions, or null when it isn't clearly that. */
const byField = (given: Fields): Fields[] | null => {
  const out: Fields[] = []
  for (const [field, v] of Object.entries(given)) {
    if (Array.isArray(v)) {
      out.push({ field, op: "in", value: v })
    } else if (isFields(v)) {
      const ops = Object.entries(v)
      if (ops.length === 0 || ops.some(([op]) => opOf(op) === null)) {
        return null
      }
      out.push(...ops.map(([op, value]) => ({ field, op: opOf(op), value })))
    } else {
      out.push({ field, op: "==", value: v })
    }
  }
  return out
}

const conditionsOf = (name: string, given: unknown, wrong: string[]): unknown => {
  if (Array.isArray(given)) {
    return given.map((c: unknown, i) => conditionOf(`${name}.${i}`, c, wrong))
  }
  if (isFields(given)) {
    const read = typeof given.field === "string" ? [given] : byField(given)
    if (read !== null) {
      return read.map((c, i) => conditionOf(`${name}.${i}`, c, wrong))
    }
  }
  wrong.push(`${name} is a list of conditions, as ${EXAMPLE}; not ${JSON.stringify(given)}`)
  return given
}

/** An ISO time with its offset: without one it's no single time. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/u

const sinceOf = (given: string, now: number | null, wrong: string[]): unknown => {
  const text = given.trim()
  if (/^\d+(?:\.\d+)?$/u.test(text)) {
    return Number(text)
  }
  const time = ISO.test(text) ? Date.parse(text) : Number.NaN
  if (now !== null && time <= now) {
    return (now - time) / 60_000
  }
  wrong.push(`since is how many minutes back, a number (60 for the last hour); not "${given}"`)
  return given
}

interface Reading {
  /** The arguments there are. */
  readonly takes: readonly string[]
  /** The sources, when a `source` could name one by mistake. */
  readonly sources?: readonly QuerySource[]
  /**
   * What an ISO `since` counts back from; none for a query asked again later (a watch), whose
   * minutes would then go back from another time.
   */
  readonly now?: number
}

const unread = (given: Fields, { takes, sources = [] }: Reading, wrong: string[]) => {
  const unknown = Object.keys(given).filter((name) => !takes.includes(name) && !HARMLESS.has(name))
  if (unknown.length > 0) {
    const named = unknown.map((name) => {
      const same = takes.filter((t) => (ARGUMENTS[t] ?? []).includes(name))
      const [near] = closest(name, takes, same)
      return near === undefined ? name : `${name} (nearest: ${near})`
    })
    wrong.push(
      `a query has no ${named.join(", ")}; it takes ${takes.join(", ")}, as {"from": "items", "where": ${EXAMPLE}}`,
    )
  }
  if (given.from === undefined && sources.some((s) => s.name === given.source)) {
    wrong.push(
      `source is who recorded an event; to read ${String(given.source)}, "from": "${String(given.source)}"`,
    )
  }
}

/** A query's arguments as its schema takes them, and what's wrong with them. */
const queryOf = (given: unknown, reading: Reading): { query: unknown; wrong: string[] } => {
  if (!isFields(given)) {
    return { query: given, wrong: [] }
  }
  const wrong: string[] = []
  unread(given, reading, wrong)
  const { latest, ...rest } = given
  const query: Record<string, unknown> = { ...rest }
  for (const name of ["where", "having"]) {
    if (query[name] !== undefined) {
      query[name] = conditionsOf(name, query[name], wrong)
    }
  }
  if (typeof query.since === "string") {
    query.since = sinceOf(query.since, reading.now ?? null, wrong)
  }
  // Newest first is how rows come: true asks for that, false for no newest row per key.
  if (typeof latest === "string") {
    query.latest = latest
  } else if (latest !== undefined && typeof latest !== "boolean") {
    wrong.push(
      `latest is a field, whose newest row per value is kept; for the newest rows, "limit": ${typeof latest === "number" ? latest : 10}`,
    )
  }
  return { query, wrong }
}

/** What a query nested in another tool's arguments takes. */
const QUERY = ["from", "where", "since", "latest", "having", "fields", "oldest", "limit"]

/**
 * Tool `t` reading queries as callers write them: its own arguments when `at` is a Reading, else
 * those under each name in `at`. What agents are told of its arguments stays the one right shape.
 */
export const readingQueries = <R>(t: Tool<R>, at: readonly string[] | (() => Reading)): Tool<R> => {
  const { input } = t
  if (input === undefined) {
    return t
  }
  const own = input["~standard"]
  const validate: typeof own.validate = async (given) => {
    if (typeof at === "function") {
      const { query, wrong } = queryOf(given, at())
      return wrong.length === 0
        ? await own.validate(query)
        : { issues: [{ message: wrong.join("; ") }] }
    }
    if (!isFields(given)) {
      return await own.validate(given)
    }
    const read: Record<string, unknown> = { ...given }
    const issues: { message: string; path: string[] }[] = []
    for (const name of at) {
      if (read[name] !== undefined) {
        const { query, wrong } = queryOf(read[name], { takes: QUERY })
        read[name] = query
        issues.push(...wrong.map((message) => ({ message, path: [name] })))
      }
    }
    return issues.length === 0 ? await own.validate(read) : { issues }
  }
  return { ...t, input: { "~standard": { ...own, validate } } }
}
