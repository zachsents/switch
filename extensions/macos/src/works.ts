// Whose a process is, and whether that work still goes on, for what this extension stops or deletes
// once it's over: its processes (strays.ts) and its scratch folder (sweeps.ts). One answer for all of
// them. A work is a thread (a task, a space's conversation) or a script Switch runs.
import { Schema } from "effect"

/** Which of these works still go on; null when that can't be told. */
export type Going = (works: readonly string[]) => Promise<ReadonlySet<string> | null>

/**
 * How a work reads once it's over. Any other status goes on: running, waiting on a watch or script of
 * its own, to be carried on (limited, interrupted), or blocked, which is unfinished by its own word.
 * A blocked one goes on even with nothing of its own running: what it left up is what it resumes
 * with, and once its block is cleared or it's dropped it reads as it ended.
 */
const OVER = new Set(["done", "failed"])

/** A script's id, as the core gives it. */
const SCRIPT = /^s-[0-9a-f]{10}$/u
export const isScript = (work: string) => SCRIPT.test(work)

/** A script's run, by its mark (`SWITCH_RUN=<id>:<run>`) or the file its host runs. */
const RUN =
  /(?:^|\s)SWITCH_RUN=(?<mark>s-[0-9a-f]{10}):|\/scripts\/(?<file>s-[0-9a-f]{10})\/run(?:\s|$)/u
const WORK = /(?:^|\s)SWITCH_WORK=(?<work>\S+)/u

/** Whose a process is, by its command and environment: the script it runs for, else the work; or null. */
export const ownerIn = (text: string) => {
  const run = RUN.exec(text)?.groups
  return run?.mark ?? run?.file ?? WORK.exec(text)?.groups?.work ?? null
}

const Rows = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        thread: Schema.NullOr(Schema.String),
        status: Schema.String,
      }),
    ),
  }),
})

const Events = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({
    events: Schema.Array(
      Schema.Struct({ payload: Schema.Struct({ thread: Schema.String, session: Schema.String }) }),
    ),
  }),
})

/** What the brain's query tool answers, as a widget calls it. */
const query = async (asked: object, timeoutMs = 30_000) => {
  const core = process.env.SWITCH_URL ?? "http://127.0.0.1:4871"
  const r = await fetch(`${core}/widgets/brain/query`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(process.env.SWITCH_TOKEN !== undefined && {
        authorization: `Bearer ${process.env.SWITCH_TOKEN}`,
      }),
    },
    body: JSON.stringify(asked),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body: unknown = await r.json()
  return { ok: r.ok, body }
}

/** The brain's rows whose `field` is one of `values`. */
const rowsOf = async (
  from: "scripts" | "work",
  field: "id" | "thread",
  values: readonly string[],
) => {
  if (values.length === 0) {
    return []
  }
  const { ok, body } = await query({
    from,
    where: [{ field, op: "in", value: values }],
    fields: [...new Set([field, "thread", "status"])],
    limit: 500,
  })
  const rows = Schema.decodeUnknownOption(Rows)(body)
  if (!ok || rows._tag === "None" || rows.value.isError === true) {
    throw new Error(`The core can't say which ${from} go on`)
  }
  return rows.value.structuredContent.rows
}

/**
 * Asks the brain. A script (an open item's check, a space's watch or service, a task's job) goes on
 * while Switch runs it, and only its own record says so: it's retired as its item closes, its task is
 * dropped or its space archived, and until then its host would only start it again. Past that, what a
 * task's script left up is the task's, and goes on while it does; what a space's left is over.
 */
export const going: Going = async (works) => {
  try {
    const scripts = await rowsOf("scripts", "id", works.filter(isScript))
    const owned = scripts.flatMap((s) =>
      s.status !== "running" && s.thread !== null && !s.thread.startsWith("space:")
        ? [{ id: s.id, thread: s.thread }]
        : [],
    )
    const asked = [...works.filter((w) => !isScript(w)), ...owned.map((s) => s.thread)]
    const rows = await rowsOf("work", "thread", [...new Set(asked)])
    const live = new Set(rows.filter((w) => !OVER.has(w.status)).map((w) => w.thread))
    return new Set([
      ...[...live].flatMap((w) => w ?? []),
      ...scripts.flatMap((s) => (s.status === "running" ? (s.id ?? []) : [])),
      ...owned.flatMap((s) => (live.has(s.thread) ? (s.id ?? []) : [])),
    ])
  } catch {
    return null
  }
}

/** Which of these agent sessions (at most 500) belong to a task that still goes on; null when that can't be told. */
export type Unfinished = (sessions: readonly string[]) => Promise<ReadonlySet<string> | null>

/** Asks the brain, which records the thread each session is for as it starts. */
export const unfinished: Unfinished = async (sessions) => {
  try {
    const { ok, body } = await query({
      from: "events",
      where: [
        { field: "type", op: "==", value: "thread.session" },
        { field: "payload.session", op: "in", value: sessions },
      ],
      limit: 500,
    })
    const found = Schema.decodeUnknownOption(Events)(body)
    if (!ok || found._tag === "None" || found.value.isError === true) {
      return null
    }
    const owned = found.value.structuredContent.events.flatMap(({ payload }) =>
      payload.thread.startsWith("task-") ? [payload] : [],
    )
    const tasks = [...new Set(owned.map((o) => o.thread))]
    const live = tasks.length === 0 ? new Set<string>() : await going(tasks)
    return live === null
      ? null
      : new Set(owned.flatMap((o) => (live.has(o.thread) ? [o.session] : [])))
  } catch {
    return null
  }
}

/** Rows the brain answers at most at once. */
const PAGE = 500
/** How far back a session may have started: long past what a compressed file is kept. */
const STARTED_DAYS = 45

const Started = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({
    events: Schema.Array(
      Schema.Struct({ seq: Schema.Finite, "payload.session": Schema.optionalKey(Schema.String) }),
    ),
  }),
})

/**
 * Every session of every task that still goes on; null when that can't be told. For asking about
 * thousands of files: `unfinished` reads every session's start again for each few hundred, this
 * once for all.
 */
export const unfinishedSessions = async (): Promise<ReadonlySet<string> | null> => {
  try {
    const { ok, body } = await query({
      from: "work",
      where: [
        { field: "thread", op: "startsWith", value: "task-" },
        ...[...OVER].map((value) => ({ field: "status", op: "!=", value })),
      ],
      fields: ["thread", "status"],
      limit: PAGE,
    })
    const rows = Schema.decodeUnknownOption(Rows)(body)
    if (!ok || rows._tag === "None" || rows.value.isError === true) {
      return null
    }
    const tasks = rows.value.structuredContent.rows.flatMap((r) => r.thread ?? [])
    // As many as it answers at most: there may be more.
    if (tasks.length >= PAGE) {
      return null
    }
    const sessions = new Set<string>()
    for (let before: number | null = null, more = tasks.length > 0; more;) {
      const page = await query(
        {
          from: "events",
          where: [
            { field: "type", op: "==", value: "thread.session" },
            { field: "payload.thread", op: "in", value: tasks },
            { field: "payload.session", op: "!=", value: "" },
            ...(before === null ? [] : [{ field: "seq", op: "<", value: before }]),
          ],
          since: STARTED_DAYS * 24 * 60,
          fields: ["seq", "payload.session"],
          limit: PAGE,
        },
        180_000,
      )
      const found = Schema.decodeUnknownOption(Started)(page.body)
      if (!page.ok || found._tag === "None" || found.value.isError === true) {
        return null
      }
      const { events } = found.value.structuredContent
      for (const e of events) {
        const id = e["payload.session"]
        if (id !== undefined) {
          sessions.add(id.toLowerCase())
        }
      }
      before = events.at(-1)?.seq ?? null
      more = events.length === PAGE
    }
    return sessions
  } catch {
    return null
  }
}
