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
  return { ok: r.ok, status: r.status, body }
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

/** Rows the brain answers at most at once. */
const PAGE = 500

const Sessions = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({
    rows: Schema.Array(Schema.Struct({ session: Schema.NullOr(Schema.String) })),
  }),
})

/** The sessions that tasks which still go on would resume; null when that can't be told. */
export type Resumable = () => Promise<ReadonlySet<string> | null>

const unknownSessions = (reason: string) => {
  console.warn(`Can't check resumable sessions: ${reason}`)
  return null
}

/**
 * Ask for the task's current session in the same read as its status. Replaying session starts
 * walked weeks of the event log twice per sweep and could miss a long-idle task. A compacted
 * task has no session until it starts again. Never take an incomplete answer as permission.
 */
export const resumable: Resumable = async () => {
  try {
    const { ok, body, status } = await query(
      {
        from: "work",
        where: [
          { field: "thread", op: "startsWith", value: "task-" },
          ...[...OVER].map((value) => ({ field: "status", op: "!=", value })),
        ],
        fields: ["session"],
        limit: PAGE,
      },
      180_000,
    )
    if (!ok) {
      return unknownSessions(`HTTP ${status}`)
    }
    const found = Schema.decodeUnknownOption(Sessions)(body)
    if (found._tag === "None" || found.value.isError === true) {
      return unknownSessions("missing or invalid work rows")
    }
    const { rows } = found.value.structuredContent
    if (rows.length >= PAGE) {
      return unknownSessions("work page full")
    }
    return new Set(
      rows.flatMap(({ session }) =>
        session === null || session === "" ? [] : [session.toLowerCase()],
      ),
    )
  } catch (error) {
    return unknownSessions(error instanceof Error ? error.name : "query failed")
  }
}
