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

/**
 * A wait for a machine's capacity to come back, as tasks word it. Not a watch for an overload (that
 * waits for the opposite), a negation ("no clearance") or a fit ("ear clearance"): Dec 13 live, the
 * first look raised those three.
 */
const CAPACITY =
  /\b(?:headroom|(?:explicit|recovery|machine|load) clearance|(?:explicit|heavy|build|free) slot|(?:on|after|until|once)\s+(?:the\s+)?(?:\S+\s+)?(?:recovery|recovers|recovered|eases|eased|calms|is idle))\b/iu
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
  const watches = db.query<{ what: string; by: number | null; when_q: string | null }, [string]>(
    "SELECT what, by, when_q FROM expectations WHERE thread = ? AND status = 'open'",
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
    const on = [r.reason ?? "", ...xs.map((x) => x.what), ...running.map((s) => s.name)]
      .filter((s) => s !== "")
      .join("; ")
    const base = {
      thread,
      parent: r.parent,
      title: r.title,
      space: spaceOfWork(db, thread) ?? HOME,
      status,
      since: r.ended_at,
      on,
    } as const
    const fires = xs.some((x) => x.by !== null || x.when_q !== null) || running.length > 0
    if (!fires) {
      return [{ ...base, why: "unbound", calm: "" }]
    }
    if (!CAPACITY.test(on)) {
      return []
    }
    vitals ??= readings(db, now)
    const all = [...vitals.keys()]
    const meant = named(on, all)
    const read = (meant.length > 0 ? meant : all).flatMap((m) => vitals?.get(m) ?? [])
    if (read.length === 0 || !read.every(isCalm)) {
      return []
    }
    return [{ ...base, why: "met", calm: read.map(said).join("; ") }]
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
