// Errors to the agent (errors.ts has the records): each is trouble in Switch, raised once and woken
// in the space the `trouble.space` dial names, never the user's chat (trouble.ts), and each closes
// itself once it's over.
// - error:<key>: an error not seen before, or back after a day without it. It closes after a day
//   without it (a deliberate test one, after ten minutes), or sooner once what failed works again
//   (`working`): an extension that crashed linked and quiet for WORKING_MS (the browser extension,
//   for a `chrome:` one), a script that failed retired or set again, a host that failed linked from
//   its machine again, and a failure of the core's, a host's or a deploy's from an older release
//   than the one running (fixed by it). One that comes back is raised again.
// - spike:<key>: one happening far more than it did: SPIKE_MIN or more in the last two hours, and
//   SPIKE_TIMES its usual rate over the day before. It closes once it isn't.
// - silent:<surface>@<machine>: a part that should be reporting and isn't. A desktop app the user
//   is at a Mac without for SILENT_DESKTOP_MS (its link to the gateway down), on a Mac it ran on in
//   the past fortnight, that Mac being there itself (presence.ts): one asleep or off the network
//   took its app with it, which isn't the app's trouble; an iPhone that opened Switchboard on
//   IPHONE_DAYS of the past week and hasn't for a day. Extensions' heartbeats and hosts gone are the
//   senses watch's (autonomy senses.ts).
import type { Database } from "bun:sqlite"
import { openSurprises, resolveSurprise, troubledWith, troubleSpace } from "@switch/autonomy"
import { Sessions } from "@switch/agent"
import { Brain, defineRead } from "@switch/brain"
import type { SpaceId } from "@switch/brain"
import { Gateway } from "@switch/gateway"
import { Effect, Layer } from "effect"

import { threadOf } from "./context.ts"
import type { ErrorRow } from "./errors.ts"
import { macs } from "./presence.ts"
import { RELEASE } from "./release.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const EVERY_MS = 30_000
/** An error not seen this long is over; one seen again after is back. */
const OVER_MS = DAY
const TEST_OVER_MS = 10 * MINUTE
/** An error whose part works again (`working`) and that hasn't come back this long is over. */
export const WORKING_MS = 30 * MINUTE

/** What shows a part works again: the gateway's linked apps, and each script's state by name. */
export interface Health {
  /** Apps linked to the gateway now (an extension's name, `<name>-<machine>` for one per Mac). */
  readonly linked: ReadonlySet<string>
  /** Each script by name: retired, or when it was last set. */
  readonly scripts: ReadonlyMap<string, { readonly retired: boolean; readonly setAt: number }>
  /** The core's release now running, "" when it doesn't know (a dev build). */
  readonly release: string
}

/** Surfaces whose rows carry the release they failed on: the core's, its hosts', its deploys'. */
const RELEASED = new Set(["core", "host", "deploy"])

/**
 * Whether the part an error came from works again, so its surprise closes before a day is up: it
 * hasn't failed for WORKING_MS, and an extension is linked again, a script was retired or set again
 * after it failed, or a host's machine has an extension linked through it again.
 */
export const working = (
  r: Pick<ErrorRow, "surface" | "machine" | "last_at" | "version">,
  health: Health,
  now: number,
) => {
  if (now - r.last_at < WORKING_MS) {
    return false
  }
  // Seen last on an older release and not since on this one: the release that's running fixed it.
  if (
    RELEASED.has(r.surface) &&
    health.release !== "" &&
    r.version !== "" &&
    r.version !== health.release
  ) {
    return true
  }
  const apps = [...health.linked]
  if (r.surface.startsWith("extension:")) {
    const name = r.surface.slice("extension:".length).split("/")[0] ?? ""
    return apps.some((a) => a === name || a === `${name}-${r.machine}`)
  }
  // The Chrome extension's: the browser extension, its Mac half, linked again.
  if (r.surface.startsWith("chrome:")) {
    return apps.some((a) => a === "browser" || a === `browser-${r.machine}`)
  }
  if (r.surface.startsWith("script:")) {
    const s = health.scripts.get(r.surface.slice("script:".length))
    return s !== undefined && (s.retired || s.setAt > r.last_at)
  }
  if (r.surface === "host") {
    return r.machine !== "" && apps.some((a) => a.endsWith(`-${r.machine}`))
  }
  return false
}

const scriptsRead = defineRead("core/errors-watch/scripts", (db: Database) => {
  const rows = db
    .query<{ name: string; status: string; set_at: number }, []>(
      "SELECT name, status, set_at FROM scripts ORDER BY set_at",
    )
    .all()
  return new Map(rows.map((s) => [s.name, { retired: s.status === "retired", setAt: s.set_at }]))
})
const SPIKE_MIN = 20
const SPIKE_TIMES = 5
/** The desktop app away this long while the user's at its Mac is silent. */
const SILENT_DESKTOP_MS = 30 * MINUTE
const DESKTOP_SEEN_MS = 14 * DAY
/** An iPhone that opened Switchboard on this many of the past seven days is one in use. */
const IPHONE_DAYS = 3
const IPHONE_SILENT_MS = DAY
/** Stack lines a surprise carries; the record has the rest. */
const SHOWN_LINES = 6

const ERROR = "error:"
const SPIKE = "spike:"
const SILENT = "silent:"

interface Rates {
  readonly key: string
  /** In this hour and the one before. */
  readonly recent: number
  /** In the 24 hours before those. */
  readonly before: number
}

/** What a look needs: errors changed since `after`, the open ones of ours, rates, the space. */
const lookRead = defineRead(
  "core/errors-watch/look",
  (db: Database, after: number, now: number) => {
    const changed = db
      .query<ErrorRow, [number]>(
        "SELECT * FROM errors WHERE last_seq > ? ORDER BY last_seq LIMIT 500",
      )
      .all(after)
    const open = openSurprises(db).filter(
      (s) => s.id.startsWith(ERROR) || s.id.startsWith(SPIKE) || s.id.startsWith(SILENT),
    )
    const hour = Math.floor(now / HOUR)
    const watched = new Set([
      ...changed.map((r) => r.key),
      ...open.filter((s) => s.id.startsWith(SPIKE)).map((s) => s.id.slice(SPIKE.length)),
    ])
    const rate = db.query<
      { recent: number | null; before: number | null },
      [number, number, string]
    >(
      `SELECT sum(CASE WHEN hour >= ?1 THEN n END) AS recent, sum(CASE WHEN hour < ?1 THEN n END) AS before
     FROM error_hours WHERE key = ?3 AND hour >= ?2`,
    )
    const rates: Rates[] = [...watched].map((key) => {
      const r = rate.get(hour - 1, hour - 25, key)
      return { key, recent: r?.recent ?? 0, before: r?.before ?? 0 }
    })
    const rows = db.query<ErrorRow, [string]>("SELECT * FROM errors WHERE key = ?")
    const ofOpen = open
      .filter((s) => s.id.startsWith(ERROR))
      .map((s) => ({ id: s.id, row: rows.get(s.id.slice(ERROR.length)) }))
    const head =
      db.query<{ seq: number | null }, []>("SELECT max(last_seq) AS seq FROM errors").get()?.seq ??
      0
    return {
      changed,
      open: open.map((s) => s.id),
      ofOpen,
      rates,
      head,
      space: troubleSpace(db),
    }
  },
)

/** Where a look starts on a core's start: what changed in the last few minutes, said again if open. */
const startRead = defineRead("core/errors-watch/start", (db: Database, since: number) => {
  const row = db
    .query<{ seq: number | null }, [number]>(
      "SELECT min(last_seq) AS seq FROM errors WHERE last_at >= ?",
    )
    .get(since)
  const head =
    db.query<{ seq: number | null }, []>("SELECT max(last_seq) AS seq FROM errors").get()?.seq ?? 0
  return row?.seq === null || row === null ? head : row.seq - 1
})

const isSpiking = (r: Rates) =>
  r.recent >= SPIKE_MIN && r.recent >= SPIKE_TIMES * Math.max(1, r.before / 12)

const where = (r: ErrorRow) =>
  `${r.surface}${r.machine === "" ? "" : ` on ${r.machine}`}${r.version === "" ? "" : ` (${r.version})`}`

const stackOf = (r: ErrorRow) => {
  const lines = r.stack.split("\n").filter((l) => l.trim() !== "")
  return lines.length === 0 ? "" : `\n${lines.slice(0, SHOWN_LINES).join("\n")}`
}

const textOf = (r: ErrorRow, back: boolean) => {
  if (r.test === 1) {
    return `Test error from ${where(r)} reached the error path (errors where key == ${r.key}): it proves the wiring, nothing to fix. "${r.message}"`
  }
  const what = back ? `Back after a day without it, ${r.kind}` : `New ${r.kind}`
  const times = r.count > 1 ? `, ${String(r.count)} times so far` : ""
  return `${what} in ${where(r)}${times}: ${r.message}${stackOf(r)}\nIts record: errors where key == ${r.key}.`
}

/** The machines the desktop app ran on lately, and each iPhone's days and last word. */
const devicesRead = defineRead("core/errors-watch/devices", (db: Database, now: number) => {
  const desktops = db
    .query<{ device: string }, [number]>(
      `SELECT DISTINCT json_extract(payload, '$.device') AS device FROM events
       WHERE type = 'client.reported' AND time > ?`,
    )
    .all(now - DESKTOP_SEEN_MS)
    .map((r) => r.device)
  const phones = db
    .query<{ device: string; days: number; last: number }, [number]>(
      `SELECT json_extract(payload, '$.device') AS device,
         count(DISTINCT CAST(time / 86400000 AS INTEGER)) AS days, max(time) AS last
       FROM events WHERE type IN ('iphone.opened', 'iphone.reported') AND time > ?
       GROUP BY 1`,
    )
    .all(now - 7 * DAY)
  const named = db.query<{ name: string | null }, [string]>(
    `SELECT json_extract(payload, '$.name') AS name FROM events
     WHERE type = 'iphone.reported' AND json_extract(payload, '$.device') = ? ORDER BY seq DESC LIMIT 1`,
  )
  return {
    desktops,
    phones: phones.map((p) => ({ ...p, name: named.get(p.device)?.name ?? p.device })),
    here: macs(db, now)
      .filter((m) => m.here)
      .map((m) => m.machine),
  }
})

/**
 * One look at the desktops: which are linked (their surprise is over), and which have been away for
 * SILENT_DESKTOP_MS with the user at their Mac all along. `awaySince` keeps each one's start between
 * looks; a Mac the user isn't at, or that isn't there, starts over.
 */
export const desktopsLook = (
  awaySince: Map<string, number>,
  got: { readonly desktops: readonly string[]; readonly here: readonly string[] },
  linked: ReadonlySet<string>,
  now: number,
) => {
  const back: string[] = []
  const silent: { machine: string; ms: number }[] = []
  for (const machine of got.desktops) {
    const up = linked.has(`desktop-${machine}`)
    if (up || !got.here.includes(machine)) {
      awaySince.delete(machine)
      if (up) {
        back.push(machine)
      }
      continue
    }
    const since = awaySince.get(machine) ?? now
    awaySince.set(machine, since)
    if (now - since >= SILENT_DESKTOP_MS) {
      silent.push({ machine, ms: now - since })
    }
  }
  return { back, silent }
}

export const errorsWatch = Layer.effectDiscard(
  Effect.gen(function* watching() {
    const brain = yield* Brain
    const sessions = yield* Sessions
    const gateway = yield* Gateway
    const wake = { threadOf, kick: sessions.kick }
    const raise = (id: string, space: SpaceId, kind: "broken" | "quiet", text: string) =>
      troubledWith({ id, space, thread: null, kind, text, count: true }, wake)

    let cursor = yield* brain.read(startRead, Date.now() - 10 * MINUTE)
    /** Since when each desktop's been away while the user's at its Mac. */
    const awaySince = new Map<string, number>()

    const errorsLook = Effect.gen(function* looking() {
      const now = Date.now()
      const got = yield* brain.read(lookRead, cursor, now)
      const open = new Set(got.open)
      for (const r of got.changed) {
        const id = `${ERROR}${r.key}`
        if (!open.has(id)) {
          yield* raise(id, got.space, "broken", textOf(r, r.first_seq <= cursor && r.count > 1))
          open.add(id)
        }
      }
      for (const rate of got.rates) {
        const id = `${SPIKE}${rate.key}`
        const row = got.changed.find((r) => r.key === rate.key)
        if (isSpiking(rate) && !open.has(id) && row !== undefined && row.test !== 1) {
          yield* raise(
            id,
            got.space,
            "broken",
            `Spiking: ${String(rate.recent)} times in the last two hours, against ${String(rate.before)} in the day before, in ${where(row)}: ${row.message}\nIts record: errors where key == ${row.key}.`,
          )
        } else if (!isSpiking(rate) && open.has(id)) {
          yield* resolveSurprise(id)
        }
      }
      const health: Health = {
        linked: new Set(gateway.tools().map((t) => t.app)),
        scripts: yield* brain.read(scriptsRead),
        release: RELEASE ?? "",
      }
      for (const o of got.ofOpen) {
        const over = o.row?.test === 1 ? TEST_OVER_MS : OVER_MS
        if (
          o.row === null ||
          o.row === undefined ||
          now - o.row.last_at > over ||
          working(o.row, health, now)
        ) {
          yield* resolveSurprise(o.id)
        }
      }
      cursor = Math.max(cursor, got.head)
    })

    const silentLook = Effect.gen(function* looking() {
      const now = Date.now()
      const got = yield* brain.read(devicesRead, now)
      const { space } = yield* brain.read(lookRead, cursor, now)
      const connected = new Set(gateway.tools().map((t) => t.app))
      const { back, silent } = desktopsLook(awaySince, got, connected, now)
      for (const machine of back) {
        yield* resolveSurprise(`${SILENT}desktop@${machine}`)
      }
      for (const { machine, ms } of silent) {
        yield* raise(
          `${SILENT}desktop@${machine}`,
          space,
          "quiet",
          `The desktop app on ${machine} has been silent ${String(Math.round(ms / MINUTE))} min while the user is at that Mac: its link to the core is down (not running, or failing to connect).`,
        )
      }
      for (const p of got.phones) {
        const id = `${SILENT}iphone@${p.name}`
        if (now - p.last < IPHONE_SILENT_MS) {
          yield* resolveSurprise(id)
        } else if (p.days >= IPHONE_DAYS) {
          yield* raise(
            id,
            space,
            "quiet",
            `The iPhone app on ${p.name} hasn't reached the core in ${String(Math.round((now - p.last) / HOUR))} h, though it did on ${String(p.days)} of the past seven days: it may not be loading or connecting.`,
          )
        }
      }
    })

    yield* Effect.forkScoped(
      Effect.andThen(
        // A start's own churn (hosts and apps linking again) settles first.
        Effect.sleep("2 minutes"),
        // periodic: errors are looked at every EVERY_MS; the error rows have no change event to wait on
        Effect.forever(
          Effect.andThen(
            Effect.ignore(errorsLook, { log: "Warn", message: "Errors couldn't be looked at" }),
            Effect.sleep(`${EVERY_MS} millis`),
          ),
        ),
      ),
    )
    yield* Effect.forkScoped(
      Effect.andThen(
        // Hosts and apps link again after a start: a desktop isn't away until they've had time.
        Effect.sleep("5 minutes"),
        // periodic: absence is a clock matter (a part silent too long); nothing is emitted when a part says nothing
        Effect.forever(
          Effect.andThen(
            Effect.ignore(silentLook, {
              log: "Warn",
              message: "Silent parts couldn't be looked at",
            }),
            Effect.sleep("1 minute"),
          ),
        ),
      ),
    )
  }),
)
