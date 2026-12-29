// Held waits: a task waiting or blocked that nothing will bring back. The supervisor (supervise.ts)
// raises each as a surprise to the task's parent or space, and resolves it once the task moves. Two
// kinds, past HELD_MS in their state:
// - unbound: blocked with no watch that can fire (an open expectation with a time or a `when`) and
//   no script of its own running. Only someone remembering lifts it.
// - met: its wait is on a machine's capacity (headroom, an overload, a "clearance") while every
//   machine it names (or, naming none, every machine) reads calm now: the condition already holds.
// The user, Dec 13: tasks told to wait for a machine "clearance" while a shared Mac was overloaded sat
// all afternoon after it recovered: "you set it to wait indefinitely for a clearance you just might
// remember to lift in the future?" A machine's capacity is decided only by its guards (the heavy
// lock, the load gate), which queue and retry by themselves.
import type { Database } from "bun:sqlite"
import type { SpaceId } from "@switch/brain"
import { HOME, ThreadId } from "@switch/brain"
import { spaceOfWork } from "@switch/autonomy"

const MIN = 60_000
/** Waiting or blocked this long on what can't fire, or on what holds already, is held. */
export const HELD_MS = 10 * MIN
/** A machine's reading this old still says how it is now. */
const FRESH_MS = 10 * MIN
/** Calm: the 5-minute load at most this per core, memory pressure normal, this much disk free. */
const CALM_LOAD = 1
const CALM_DISK_GB = 10

// Match a dependency at the start, not instructions for after the watch fires.
// A recovery needs a machine subject: "after successful recovery" isn't a load gate.
const WAIT =
  /^(?:(?:held|blocked|waiting|wait|paused|resume|retry|no heavy work)\s+)?(?:(?:for|on|after|until|once|when|pending|recheck)\s+)?(?:the\s+)?/iu
const RESOURCE =
  /^(?:(?:more|enough|sufficient|free|cpu|memory|disk)\s+)*(?:headroom|load (?:eases|drops|calms)|(?:explicit |recovery |machine |load )+clearance|(?:explicit|heavy|build|free) slot)\b/iu
const RECOVERY = /^(?:recovery|recovers|recovered|eases|eased|calms|is idle|clearance)\b/iu

/** Parts of a machine's name too common to say which machine a text means. */
const GENERIC = new Set(["macbook", "macos", "linux", "host", "local", "server", "desktop"])

export interface Held {
  readonly parent: ThreadId
  readonly thread: ThreadId
  readonly title: string
  readonly space: SpaceId
  readonly status: "waiting" | "blocked"
  /** When it entered this state: its last turn's end. */
  readonly since: number
  readonly on: string
  readonly why: "unbound" | "met"
  /** For `met`: the machines read and how each reads. */
  readonly calm: string
}

interface Row {
  readonly parent: ThreadId
  readonly thread: string
  readonly title: string
  readonly status: string
  readonly ended_at: number
  readonly reason: string | null
}

interface Reading {
  readonly machine: string
  readonly time: number
  readonly load5: number | null
  readonly cores: number | null
  readonly pressure: string | null
  readonly diskFreeGb: number | null
}

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const num = (v: unknown) => (typeof v === "number" ? v : null)

/** Each machine's latest reading (its extension's `<name>.vitals`) within FRESH_MS. */
const readings = (db: Database, now: number): Map<string, Reading> => {
  const out = new Map<string, Reading>()
  const rows = db
    .query<{ time: number; payload: string }, [number]>(
      `SELECT time, payload FROM events WHERE time > ? AND type IN (SELECT extension || '.vitals' FROM extensions)
       ORDER BY seq`,
    )
    .all(now - FRESH_MS)
  for (const r of rows) {
    let p: unknown
    try {
      p = JSON.parse(r.payload)
    } catch {
      continue
    }
    if (!isRecord(p)) {
      continue
    }
    const o = p
    if (typeof o.machine !== "string" || o.machine === "") {
      continue
    }
    out.set(o.machine, {
      machine: o.machine,
      time: r.time,
      load5: num(o.load5),
      cores: num(o.cores),
      pressure: typeof o.pressure === "string" ? o.pressure : null,
      diskFreeGb: num(o.diskFreeGb),
    })
  }
  return out
}

const isCalm = (r: Reading) =>
  r.load5 !== null &&
  r.cores !== null &&
  r.cores > 0 &&
  r.load5 / r.cores <= CALM_LOAD &&
  r.pressure === "normal" &&
  (r.diskFreeGb === null || r.diskFreeGb >= CALM_DISK_GB)

const said = (r: Reading) =>
  `${r.machine}: load ${String(r.load5)} on ${String(r.cores)} cores, memory ${r.pressure ?? "unknown"}${r.diskFreeGb === null ? "" : `, ${String(r.diskFreeGb)} GB free`}`

/** The machines a text names, by a distinctive part of their names ("tower" of "lab-desk-tower"). */
const named = (text: string, all: readonly string[]) =>
  all.filter((m) =>
    m
      .toLowerCase()
      .split(/[-_.\s]+/u)
      .some(
        (part) =>
          part.length >= 4 &&
          !GENERIC.has(part) &&
          new RegExp(`\\b${part.replaceAll(/[^a-z0-9]/gu, "")}\\b`, "iu").test(text),
      ),
  )

const capacity = (wait: string) => {
  const condition = wait.trim().replace(WAIT, "")
  if (RESOURCE.test(condition)) {
    return { text: condition.split(/[.,;:\n]/u, 1)[0] ?? "", needsName: false }
  }
  const subject = /^(?:explicit\s+)?(?<name>[\w.-]+)(?:['’]s)?\s+/iu.exec(condition)
  if (subject?.groups?.name === undefined) {
    return null
  }
  const need = condition.slice(subject[0].length)
  return RESOURCE.test(need) || RECOVERY.test(need)
    ? { text: subject.groups.name, needsName: true }
    : null
}

/** Tasks held past HELD_MS as of `now`. */
export const heldOf = (db: Database, now: number): Held[] => {
  const rows = db
    .query<Row, [number]>(
      `SELECT t.thread, t.parent, t.title, t.status, t.ended_at, b.reason FROM threads t
         LEFT JOIN thread_blocks b ON b.thread = t.thread
       WHERE t.thread LIKE 'task-%' AND t.parent IS NOT NULL
         AND t.status NOT IN ('running', 'limited') AND t.ended_at > 0 AND t.ended_at <= ?
         AND (b.thread IS NOT NULL OR (t.status = 'done' AND (
           EXISTS (SELECT 1 FROM expectations x WHERE x.thread = t.thread AND x.status = 'open')
           OR EXISTS (SELECT 1 FROM scripts s WHERE s.thread = t.thread AND s.status = 'running'))))`,
    )
    .all(now - HELD_MS)
  if (rows.length === 0) {
    return []
  }
  const watches = db.query<
    { what: string; item: number; by: number | null; when_q: string | null },
    [string]
  >(
    `SELECT what, by, when_q, CASE WHEN json_valid(when_q) THEN json_extract(when_q, '$.from') IS 'items' ELSE 0 END AS item
       FROM expectations WHERE thread = ? AND status = 'open'`,
  )
  const scripts = db.query<{ name: string }, [string]>(
    "SELECT name FROM scripts WHERE thread = ? AND status = 'running'",
  )
  let vitals: Map<string, Reading> | null = null
  return rows.flatMap((r): Held[] => {
    const thread = ThreadId.make(r.thread)
    const xs = watches.all(r.thread)
    const running = scripts.all(r.thread)
    const status = r.reason === null ? "waiting" : "blocked"
    const base = {
      thread,
      parent: r.parent,
      title: r.title,
      space: spaceOfWork(db, thread) ?? HOME,
      status,
      since: r.ended_at,
    } as const
    const fires = xs.some((x) => x.by !== null || x.when_q !== null) || running.length > 0
    if (!fires) {
      const on = [r.reason, ...xs.map((x) => x.what)].filter(Boolean).join("; ")
      return [{ ...base, on, why: "unbound", calm: "" }]
    }
    // A block declares its own dependency. Otherwise each watch stands alone:
    // never borrow a machine, condition or clearance from a sibling or script name.
    const waits = r.reason === null ? xs.filter((x) => !x.item).map((x) => x.what) : [r.reason]
    for (const on of waits) {
      const gate = capacity(on)
      if (!gate) {
        continue
      }
      vitals ??= readings(db, now)
      const latest = vitals
      const all = [...latest.keys()]
      const matches = named(gate.text, all)
      const machines = matches.length > 0 || gate.needsName ? matches : all
      const read = machines.flatMap((m) => latest.get(m) ?? [])
      if (read.length > 0 && read.every(isCalm)) {
        return [{ ...base, on, why: "met", calm: read.map(said).join("; ") }]
      }
    }
    return []
  })
}

const mins = (ms: number) => `${Math.round(ms / MIN)} min`

/** What the surprise says: the task, what it waits on, why nothing will bring it back. */
export const heldText = (h: Held, now: number) => {
  const link = `[${h.title}](switchboard://thread/${h.thread})`
  const why =
    h.why === "unbound"
      ? "Nothing can bring it back: no open watch with a time or a `when`, no script of its own running. Only someone remembering would lift it."
      : `What it waits on already holds: ${h.calm} (calm now). A machine's capacity is decided only by its guards (the heavy lock, the load gate), which queue and retry by themselves.`
  return `${link} has been ${h.status} ${mins(now - h.since)} on: ${h.on || "nothing it names"}. ${why} Steer it (task_steer) to go on now, or to wait on something that fires by itself (expect with \`when\` on the record it waits for, or a script that ends when it happens); never on a clearance or go-ahead from you or another task. This closes once it moves.`
}
