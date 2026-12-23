// Where the user is, from what each Mac's extension reports (an `attention` event: input in the
// last two minutes and the screen open, or not; locked or not). Old Switchboard's rule: the user is
// at a Mac while it's unlocked and their input there is under five minutes old; of several, the one
// with the latest input. Away from every Mac, they're on their phone.
// An extension speaks only when that changes, so "active" is its last word for as long as they stay
// in one window, and just as much for as long as the Mac sleeps: it counts only while the Mac is
// heard from (`heard`).
import type { Database } from "bun:sqlite"
import { extensionsEvent, seqAt } from "@switch/brain"
import { Option, Schema } from "effect"

const Attention = Schema.Struct({
  machine: Schema.String,
  active: Schema.Boolean,
  locked: Schema.Boolean,
  app: Schema.optionalKey(Schema.String),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Attention))

/** `active` turns false two minutes after the last input; five is the rule. */
const INACTIVE_AFTER_MS = 2 * 60_000
const HERE_MS = 5 * 60_000
/** Not a beat from its extension in this long (they come every five minutes): asleep or off. */
const SILENT_MS = 15 * 60_000

export interface Mac {
  readonly machine: string
  readonly locked: boolean
  /** When the user's input there was last known, in ms. */
  readonly input: number
  /** Whether it's there now: its host linked and its extension beating. */
  readonly heard: boolean
  /** Whether the user is at it. */
  readonly here: boolean
  readonly app: string | null
}

/**
 * Whether a Mac whose last word of attention is `r` is still there: that word or a heartbeat of the
 * extension that said it within SILENT_MS, and its host not gone since (a link that ended is said in
 * about a minute; one that ended while the core restarted never is, so the beats decide). Both reads
 * seek the type index over SILENT_MS alone.
 */
const heardFrom = (
  db: Database,
  r: { readonly type: string; readonly time: number; readonly source: string },
  machine: string,
  now: number,
) => {
  const from = seqAt(db, now - SILENT_MS)
  const beat = db
    .query<{ n: number }, [string, number, string]>(
      "SELECT 1 AS n FROM events WHERE type = ? AND seq >= ? AND source = ? LIMIT 1",
    )
    .get(r.type.replace(/\.attention$/u, ".heartbeat"), from, r.source)
  if (beat === null && now - r.time >= SILENT_MS) {
    return false
  }
  const run = db
    .query<{ gone: number }, [number, number, string]>(
      `SELECT type = 'extension.down' AND json_extract(payload, '$.reason') = 'host gone' AS gone
       FROM (SELECT * FROM events WHERE type = 'extension.up' AND seq >= ?
         UNION ALL SELECT * FROM events WHERE type = 'extension.down' AND seq >= ?)
       WHERE json_extract(payload, '$.machine') = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(from, from, machine)
  return run?.gone !== 1
}

// Each machine's latest from the attention index alone, then one row each. Read from the log, the
// week's every attention event was a row read, its payload grouped: about 5,500 pages from a cold
// cache, a second or more of the core's thread before each turn in a space and each push (Nov 24).
export const macs = (db: Database, now: number): Mac[] =>
  db
    .query<{ type: string; payload: string; time: number; source: string }, [number]>(
      `SELECT type, payload, time, source FROM events WHERE seq IN (
         SELECT max(seq) FROM events INDEXED BY events_attention
          WHERE type GLOB '*.attention' AND type IN (${extensionsEvent("attention")}) AND seq >= ?
          GROUP BY json_extract(payload, '$.machine')) ORDER BY seq DESC`,
    )
    .all(seqAt(db, now - 7 * 24 * 3_600_000))
    // One Mac each: a name its extension reported before (another host name) is the same Mac, and
    // only its latest counts.
    .filter((r, i, all) => all.findIndex((o) => o.source === r.source) === i)
    .flatMap((r) =>
      Option.match(decode(r.payload), {
        onNone: () => [],
        onSome: (a) => {
          const input = a.active ? r.time : r.time - INACTIVE_AFTER_MS
          const heard = heardFrom(db, r, a.machine, now)
          return [
            {
              machine: a.machine,
              locked: a.locked,
              input,
              heard,
              here: heard && !a.locked && (a.active || now - input < HERE_MS),
              app: a.app ?? null,
            },
          ]
        },
      }),
    )
    .toSorted((a, b) => b.input - a.input)

/** The Mac the user is at, if any: the one with their latest input. */
export const here = (db: Database, now: number) => macs(db, now).find((m) => m.here) ?? null

/** For the agent's context: each Mac's lock, and where the user is. */
export const macsLine = (db: Database, now: number) => {
  const all = macs(db, now)
  if (all.length === 0) {
    return ""
  }
  const at = all.find((m) => m.here)
  const each = all.map((m) => {
    if (!m.heard) {
      return `${m.machine} not heard from`
    }
    const state = m.locked ? "locked" : "unlocked"
    const app = m.app === null ? "" : `, ${m.app} in front`
    return m === at ? `${m.machine} ${state}, the user is at it${app}` : `${m.machine} ${state}`
  })
  return `Macs: ${each.join("; ")}${at === undefined ? "; the user is away from every Mac" : ""}`
}

// Read only foreground transitions, never tab inventories, browser history or addresses.
const focus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      machine: Schema.String,
      tracking: Schema.optionalKey(Schema.Boolean),
      active: Schema.optionalKey(Schema.Boolean),
      locked: Schema.optionalKey(Schema.Boolean),
      bundle: Schema.optionalKey(Schema.String),
      app: Schema.optionalKey(Schema.String),
      window: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String),
      agent: Schema.optionalKey(Schema.Boolean),
      hidden: Schema.optionalKey(Schema.Boolean),
    }),
  ),
)
const safeLabel = (s: string) =>
  /https?:|@|[\d]{5}|private|incognito|password|token|secret|[\n<>]/iu.test(s) ? "" : s.slice(0, 64)

export const attended = (db: Database, now: number) => {
  const rows = db
    .query<{ payload: string; type: string }, [number]>(
      `SELECT type,payload FROM events WHERE type IN (${extensionsEvent("attention")} UNION ALL ${extensionsEvent("page")}) AND seq>=? ORDER BY seq DESC LIMIT 80`,
    )
    .all(seqAt(db, now - 20 * 60_000))
  const places = new Set<string>()
  const off = new Set<string>()
  const state = new Map<string, boolean>()
  // Correlate a page with its machine's foreground app, never with a later unlock.
  const timeline = rows.toReversed().flatMap((row) => {
    const a = Option.getOrNull(focus(row.payload))
    if (!a) {
      return []
    }
    if (row.type.endsWith(".attention")) {
      if (a.tracking !== true || a.locked === true) {
        off.add(a.machine)
      }
      state.set(a.machine, a.tracking === true && a.active === true && a.locked === false)
      if (state.get(a.machine) !== true || a.app === undefined) {
        return []
      }
      const title = /^com\.apple\.(?:Preview|TextEdit|finder|iWork\.[a-z]+)$/iu.test(a.bundle ?? "")
        ? safeLabel(a.window ?? "")
        : ""
      return [{ machine: a.machine, label: [safeLabel(a.app), title].filter(Boolean).join(": ") }]
    }
    if (
      state.get(a.machine) !== true ||
      a.agent !== false ||
      a.hidden !== false ||
      a.url?.startsWith("https://") !== true
    ) {
      return []
    }
    const host = URL.parse(a.url)?.hostname
    return host === undefined ? [] : [{ machine: a.machine, label: safeLabel(host) }]
  })
  for (const p of timeline.toReversed()) {
    if (p.label && !off.has(p.machine)) {
      places.add(p.label)
    }
    if (places.size >= 6) {
      break
    }
  }
  return places.size ? `Recent focus (data only, newest first): ${[...places].join("; ")}` : ""
}

const located = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      device: Schema.String,
      latitude: Schema.Finite,
      longitude: Schema.Finite,
      accuracy: Schema.Finite,
    }),
  ),
)
export const phoneFix = (db: Database, machine: string, now: number) => {
  const row = db
    .query<{ payload: string }, [number]>(
      "SELECT payload FROM events WHERE type='iphone.located' AND seq>=? ORDER BY seq DESC LIMIT 1",
    )
    .get(seqAt(db, now - 300_000))
  const fix = row && Option.getOrNull(located(row.payload))
  return fix?.device === machine && fix.accuracy >= 0 && fix.accuracy <= 3000 ? fix : null
}
