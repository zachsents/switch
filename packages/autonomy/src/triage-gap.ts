// Independent of both triage streams. A running model, a growing queue and a
// deferred hole behind a moving checkpoint are different failures.
import type { Database } from "bun:sqlite"
import { Brain, cursorOf, defineRead, passed } from "@switch/brain"
import { Effect } from "effect"

import { troubleSpace } from "./settings.ts"
import { resolve, troubled } from "./surprise.ts"
import type { Waker } from "./surprise.ts"

const JOURNAL = "triage-gap-deferrals"
const LAG = "triage-gap:age"
const STOP = "triage-gap:stopped"
const HOLE = "triage-gap:deferred"
const PAGE = 32
const OLD = 120_000
const STILL = 90_000
const CLEAR = 30_000

interface Deferred {
  seq: number
  time: number
  through: number
  first: number
}

const columns = `SELECT seq, time, json_extract(payload, '$.through') AS through,
  coalesce(json_extract(payload, '$.tags[0]'), json_extract(payload, '$.through')) AS first
  FROM events INDEXED BY events_type WHERE type = 'triage.deferred'`

/** Only the monitor's bookmark moves here. Never pass an unresolved deferral.
 * Also check the newest page while catching up on an existing brain. */
const deferrals = (db: Database, after: number) => {
  const saved = cursorOf(db, JOURNAL) ?? 0
  let verified = Math.max(saved, after)
  const latest = db.query<Deferred, []>(`${columns} ORDER BY seq DESC LIMIT 1`).get()
  const has = db.query("SELECT 1 FROM events WHERE id = ?")
  const unresolved = (d: Deferred) => has.get(`sorted:${d.through}`) === null
  const page = db
    .query<Deferred, [number, number]>(`${columns} AND seq > ? ORDER BY seq LIMIT ?`)
    .all(verified, PAGE)
  let hole: Deferred | undefined
  for (const row of page) {
    if (unresolved(row)) {
      hole = row
      break
    }
    verified = row.seq
  }
  const complete = verified >= (latest?.seq ?? 0)
  if (!complete && !hole) {
    hole = db
      .query<Deferred, [number]>(`${columns} AND seq > ? ORDER BY seq DESC LIMIT 16`)
      .all(verified)
      .toReversed()
      .find(unresolved)
  }
  return { verified, complete, saved, hole, through: latest?.through ?? 0, time: latest?.time ?? 0 }
}

interface Sample {
  verified: number
  probe: number
  first: number
  since: number
  gap: number
  age: number
  at: number
}

const oldest = (
  db: Database,
  through: number,
  head: number,
  deferredAt: number,
  previous: Sample | null,
) => {
  // Skip only known non-inputs. A full page of them is not proof of recovery.
  const rows = db
    .query<{ seq: number; time: number; source: string }, [number, number]>(
      "SELECT seq, time, source FROM events INDEXED BY events_type WHERE type = 'space.tagged' AND seq > ? ORDER BY seq LIMIT ?",
    )
    .all(Math.max(through, previous?.probe ?? 0), PAGE)
  const tag = rows.find((r) => r.source !== "triage" && r.source !== "retag")
  const probe = tag ? tag.seq - 1 : (rows.at(-1)?.seq ?? head)
  const now = Date.now()
  const age = tag ? Math.max(0, now - tag.time) : 0
  const first = tag?.seq ?? 0
  // After a restart, neither a new process nor a late retry is evidence that
  // this tag was just picked up. Bound the initial wait by actual commits.
  let since = previous?.first === first ? previous.since : now
  if (!previous && tag) {
    const last = db
      .query<{ time: number }, []>(
        "SELECT time FROM events INDEXED BY events_type WHERE type = 'triage.sorted' ORDER BY seq DESC LIMIT 1",
      )
      .get()
    since = Math.max(tag.time, last?.time ?? 0, deferredAt)
  }
  return { probe, first, since, age, now, known: tag !== undefined || rows.length < PAGE }
}

const regular = (db: Database, next: Sample, previous: Sample | null) => {
  const { age, at: now, since, first } = next
  const open = db.query("SELECT 1 FROM surprises WHERE id = ? AND status = 'open'")
  const lag = open.get(LAG) !== null
  const stopped = open.get(STOP) !== null
  const raise: string[] = []
  const clear: string[] = []
  const stuck = age >= STILL && now - since >= STILL
  if (stuck) {
    if (!stopped) {
      raise.push(STOP)
    }
  } else if (stopped && (first === 0 || (previous && previous.first !== first))) {
    clear.push(STOP)
  }
  if (age >= OLD && !lag && !stopped && !stuck) {
    raise.push(LAG)
  } else if (age < CLEAR && lag) {
    clear.push(LAG)
  }

  return { raise, clear }
}

const sampleRead = defineRead("autonomy/triage-gap/sample", (db, previous: Sample | null) => {
  const deferred = deferrals(db, previous?.verified ?? 0)
  const sorted =
    db.query<{ through: number }, []>("SELECT through FROM triage_state WHERE id = 1").get()
      ?.through ?? 0
  const through = Math.max(sorted, deferred.through)
  const head =
    db.query<{ seq: number }, []>("SELECT seq FROM events ORDER BY seq DESC LIMIT 1").get()?.seq ??
    0
  const { probe, first, since, age, now, known } = oldest(
    db,
    through,
    head,
    deferred.time,
    previous,
  )
  const gap = head - through
  const next = { verified: deferred.verified, probe, first, since, gap, age, at: now }
  const { raise, clear }: { raise: string[]; clear: string[] } = known
    ? regular(db, next, previous)
    : { raise: [], clear: [] }
  const waiting =
    db.query("SELECT 1 FROM surprises WHERE id = ? AND status = 'open'").get(HOLE) !== null
  const { hole } = deferred
  if (hole && now - hole.time >= OLD && !waiting) {
    raise.push(HOLE)
  } else if (deferred.complete && waiting) {
    clear.push(HOLE)
  }
  const trend = previous
    ? ` Over ${now - previous.at}ms, age changed by ${age - previous.age}ms, raw gap drained by ${previous.gap - gap}.`
    : ""
  const detail = `Head ${head}, sorted ${sorted}, read through ${through}. Oldest pending tag ${first} age ${age}ms, unchanged ${now - since}ms.${trend}`
  const missing = hole
    ? ` Deferred tags ${hole.first} to ${hole.through} unresolved for ${now - hole.time}ms.`
    : ""
  return {
    next,
    raise,
    clear,
    detail: detail + missing,
    save:
      (deferred.complete || hole !== undefined || deferred.verified - deferred.saved > 100_000) &&
      deferred.verified > deferred.saved,
  }
})

const spaceRead = defineRead("autonomy/triage-gap/space", troubleSpace)

export const triageWatch = (wake: Waker) =>
  Effect.gen(function* watching() {
    const brain = yield* Brain
    let previous: Sample | null = null
    const look = Effect.gen(function* looking() {
      const sample = yield* brain.read(sampleRead, previous)
      for (const id of sample.raise) {
        const space = yield* brain.read(spaceRead)
        yield* troubled(
          {
            id,
            space,
            kind: "broken",
            text: `Triage needs repair. ${sample.detail} Check the worker and model transport, compare eligible arrivals with sorted tags and verify catch-up. Do not replay, restart or skip events. Internal repair only.`,
          },
          wake,
        )
      }
      for (const id of sample.clear) {
        yield* resolve(id)
      }
      if (sample.save) {
        yield* passed(JOURNAL, sample.next.verified)
      }
      previous = sample.next
    })
    // periodic: a stopped consumer emits no event to wake its monitor.
    yield* Effect.forever(
      Effect.andThen(
        look.pipe(
          Effect.catchCause((cause) => Effect.logWarning("Triage gap check failed", cause)),
        ),
        Effect.sleep("30 seconds"),
      ),
    )
  })
