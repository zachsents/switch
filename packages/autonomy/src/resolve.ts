// Items that close themselves (Switchboard's `resolve_when`; core/watches.rs, `Origin::Resolve`): an
// open item's `resolveWhen` query (records-query.ts) runs again whenever a record arrives that can
// change what it finds, at most every 3 s (a slow one less often), and each minute when it depends
// on the time. The first row it finds closes the item as resolved, with what it found, and whoever
// waits on it hears (core/asks.ts). Nothing here asks a model; an item whose `resolveWhen` isn't a
// query is left to triage, which reads it as words.
import { Brain, defineRead, onKick } from "@switch/brain"
import type { BrainShape, StoredEvent } from "@switch/brain"
import { Effect, Queue, Stream } from "effect"

import { CloseItem, getItem, items } from "./items.ts"
import type { ActionItem } from "./items.ts"
import { field } from "./json.ts"
import { byEntityAlone, noteType, prepare, run, wakes } from "./records-query.ts"
import type { Prepared } from "./records-query.ts"

/** How often a query runs, at the most. */
const EVERY_MS = 3000
/** A query slow to answer runs this many times its answer's time apart, at the least. */
const SPACING = 20
/** How often one that depends on the time runs with nothing arriving. */
const TIMELY_MS = 60_000
/** How much of what it found is kept with why it closed. */
const FOUND_CHARS = 600

interface Watch {
  readonly item: ActionItem
  readonly prepared: Prepared
  dirty: boolean
  next: number
  ran: number | null
  failing: string | null
  /**
   * The log's head its last run found nothing through, for one `byEntityAlone`: the next reads only
   * the entities later records are about. Its first run here reads them all.
   */
  through: number | null
}

const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max)}…`)

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The watch an open item that closes itself is, when its `resolveWhen` is a query. */
const watchOf = (i: ActionItem | null, zone: string): Watch | null => {
  const when = i?.resolveWhen?.trim() ?? ""
  if (i?.status !== "open" || i.completion === "owner" || when === "") {
    return null
  }
  try {
    return {
      item: i,
      prepared: prepare(when, zone),
      dirty: true,
      next: 0,
      ran: null,
      failing: null,
      through: null,
    }
  } catch {
    return null
  }
}

/**
 * Its first row now, or why it can't run, from entities records after `after` are about when it's
 * given; with the head it ran through and the entities the run read (`members`), which the run keeps
 * on the query it was given, a copy in the reader, for `firstRow` to keep on the watch's.
 */
const firstRowRead = defineRead(
  "autonomy/resolve/first-row",
  (db, p: Prepared, zone: string, after: number | null) => {
    // In the read's one transaction: what it ran through is what it read.
    const head =
      db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0
    try {
      return { row: run(db, p, Date.now(), zone, after).rows[0] ?? null, head, members: p.members }
    } catch (error) {
      return { error: messageOf(error), members: p.members }
    }
  },
)

/** Its first row now, or why it can't run. */
const firstRow = (brain: BrainShape, watch: Watch, zone: string) =>
  Effect.map(
    brain.read(
      firstRowRead,
      watch.prepared,
      zone,
      byEntityAlone(watch.prepared) ? watch.through : null,
    ),
    (found) => {
      watch.prepared.members = found.members
      return found
    },
  )

const headRead = defineRead(
  "autonomy/resolve/head",
  (db) =>
    db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0,
)
const openRead = defineRead("autonomy/resolve/open", (db) => items(db, { status: "open" }))
const itemRead = defineRead("autonomy/resolve/item", getItem)

export const resolveWatch = Effect.gen(function* watching() {
  const brain = yield* Brain
  const zone = Temporal.Now.timeZoneId()
  const watches = new Map<string, Watch>()
  const keep = (id: string, i: ActionItem | null) => {
    const watch = watchOf(i, zone)
    if (watch === null) {
      watches.delete(id)
    } else {
      watches.set(id, watch)
    }
  }

  // Listening from before reading, so nothing between slips by.
  const from = yield* brain.read(headRead)
  for (const i of yield* brain.read(openRead)) {
    keep(i.id, i)
  }
  // A step runs as a watch is made or marked dirty, and at the time the next is due.
  const kick = yield* Queue.sliding<true>(1)
  const arrived = (e: StoredEvent) =>
    Effect.gen(function* arriving() {
      noteType(e)
      const id = field(e.payload, "id")
      if (e.type.startsWith("item.") && typeof id === "string") {
        keep(id, yield* brain.read(itemRead, id))
        yield* Queue.offer(kick, true)
        return
      }
      let dirtied = false
      for (const watch of watches.values()) {
        if (!watch.dirty && wakes(watch.prepared, e)) {
          watch.dirty = true
          dirtied = true
        }
      }
      if (dirtied) {
        yield* Queue.offer(kick, true)
      }
    })
  yield* Effect.forkScoped(
    brain.changes(from).pipe(Stream.runForEach((e) => Effect.ignore(arrived(e), { log: "Warn" }))),
  )

  const close = (watch: Watch, row: unknown) =>
    brain.dispatch({
      id: `resolved:${watch.item.id}:${watch.item.openedAt}`,
      type: CloseItem.type,
      source: "autonomy",
      payload: {
        id: watch.item.id,
        status: "resolved",
        why: `My senses confirmed it: \`${watch.prepared.text}\` found ${clip(JSON.stringify(row), FOUND_CHARS)}`,
      },
    })

  // Runs what's due, one at a time, and closes what found something; returns when the next is due.
  const step = Effect.gen(function* stepping() {
    for (const [id, watch] of watches) {
      const now = Date.now()
      const timely = watch.prepared.timely && (watch.ran === null || now - watch.ran >= TIMELY_MS)
      if (!((watch.dirty && now >= watch.next) || timely)) {
        continue
      }
      const started = performance.now()
      const found = yield* firstRow(brain, watch, zone)
      const took = performance.now() - started
      watch.ran = Date.now()
      watch.dirty = false
      watch.next = watch.ran + Math.max(EVERY_MS, took * SPACING)
      if ("error" in found) {
        if (watch.failing !== found.error) {
          yield* Effect.logWarning(`item ${id}'s resolve_when fails (${found.error})`)
        }
        watch.failing = found.error
      } else if (found.row !== null && watches.get(id) === watch) {
        watches.delete(id)
        yield* Effect.ignore(close(watch, found.row), { log: "Warn" })
      } else {
        watch.failing = null
        if (found.row === null && byEntityAlone(watch.prepared)) {
          watch.through = found.head
        }
      }
    }
    const due = [...watches.values()].flatMap((w) => [
      ...(w.dirty ? [w.next] : []),
      ...(w.prepared.timely ? [w.ran === null ? 0 : w.ran + TIMELY_MS] : []),
    ])
    return due.length === 0 ? null : Math.min(...due)
  })
  return yield* onKick("resolve_when", kick, step)
})
