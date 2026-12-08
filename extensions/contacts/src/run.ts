// What runs beyond single tool calls: the whole import, and the loops that keep senders and other
// sources coming in and changes going out.
import { readFileSync } from "node:fs"
import { AppEvents, Host, Log } from "switch-ext-kit"
import type { Followed } from "switch-ext-kit"
import { Duration, Effect, Layer, Queue, Schedule, Stream } from "effect"

import { importApple, importGoogle, importOffered, takeSenders } from "./ingest.ts"
import { CORE_AWAY, askForGoogle, brainEvents, tokensThrough } from "./core.ts"
import type { Where } from "./core.ts"
import { parse, rec } from "./json.ts"
import { FOLLOWS, seenOf } from "./senders.ts"
import { googleConnected } from "./google.ts"
import { attempt, beat, setFailing, setNote, several, why } from "./heartbeat.ts"
import { keepEvent, kept, keptLine, tried } from "./kept.ts"
import { take } from "./merge.ts"
import { contactEvents } from "./model.ts"
import { push } from "./push.ts"
import { load, markImported, save } from "./state.ts"
import { batchId } from "./store.ts"

const MINUTE = 60_000

const failed = (error: Error) => ({ error: error.message })

/** A book's import: its error is the part's trouble until one works. */
const tracked = (part: string) => ({
  ok: () =>
    Effect.sync(() => {
      setFailing(part, null)
    }),
  failed: (error: Error) =>
    Effect.sync(() => {
      setFailing(part, error.message)
      return failed(error)
    }),
})

/**
 * Apple and Google, each the first time it can be read (`again`: once more), merged only where a
 * card is surely someone already there. Google waits for its connection; `ask` asks for it.
 */
export const importBooks = (again: boolean, ask: boolean) =>
  Effect.gen(function* importing() {
    const { imported } = load()
    const appleImport = tracked("apple import")
    const apple =
      again || imported.apple === undefined
        ? yield* importApple.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                markImported("apple")
              }),
            ),
            Effect.tap(appleImport.ok),
            Effect.catch(appleImport.failed),
          )
        : null
    // A core away says nothing of the account: no ask, and Google waits for the next round.
    const reached = yield* Effect.result(googleConnected)
    const connected = reached._tag === "Success" && reached.success
    if (reached._tag === "Success" && !connected && ask) {
      yield* askForGoogle
    }
    const googleImport = tracked("google import")
    const google =
      (again || imported.google === undefined) && connected
        ? yield* importGoogle.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                markImported("google")
              }),
            ),
            Effect.tap(googleImport.ok),
            Effect.catch(googleImport.failed),
          )
        : null
    const missing = reached._tag === "Failure" ? reached.failure.message : "Google isn't connected"
    return { apple, google: connected ? google : { error: missing } }
  })

/** The books (each once) and other sources, with counts. */
export const importAll = (again: boolean) =>
  Effect.gen(function* importing() {
    const { apple, google } = yield* importBooks(again, true)
    const others = yield* importOffered().pipe(
      Effect.catch((error) => Effect.succeed(failed(error))),
    )
    return { apple, google, others }
  })

const published = new Set<string>(contactEvents.map((e) => e.type))

/**
 * The extension's own log, forwarded to whoever subscribed (Switch's brain), from where it left
 * off. An event refused is kept, with why, and the rest go on.
 */
const forward = Effect.gen(function* forwarding() {
  const log = yield* Log
  const events = yield* AppEvents
  yield* log.changes(load().forwarded).pipe(
    Stream.runForEach((e) =>
      Effect.gen(function* sending() {
        if (published.has(e.type)) {
          const sent = { id: e.id, type: e.type, payload: e.payload }
          const error = yield* attempt(events.emit(sent))
          if (error !== null) {
            keepEvent(sent, error)
          }
        }
        const s = load()
        s.forwarded = e.seq
        save(s)
      }),
    ),
  )
})

/** Forwarding for good: when it stops, that's its trouble, and it starts again a minute later. */
const forwarding = Effect.gen(function* again() {
  setFailing("forwarding", null)
  const error = (yield* attempt(forward)) ?? "stopped"
  setFailing("forwarding", error)
  return yield* Effect.fail(new Error(error))
}).pipe(Effect.retry(Schedule.spaced("1 minute")))

/** At most this many skipped are tried again a round. */
const RETRIES = 50

/** What earlier passes skipped, tried again, oldest first. */
const retry = Effect.gen(function* retrying() {
  const events = yield* AppEvents
  for (const k of kept().slice(0, RETRIES)) {
    tried(
      k.key,
      k.kind === "record"
        ? yield* attempt(
            take(k.record, batchId(`retry-${k.source}`), `retry ${k.source}`, k.matching),
          )
        : yield* attempt(events.emit({ id: k.id, type: k.type, payload: k.payload })),
    )
  }
})

/** The last message handled: the kit's follow.json (its folder's) until one is handled here. */
let handled = (() => {
  try {
    const { after } = rec(parse(readFileSync("follow.json", "utf-8")))
    return typeof after === "number" ? after : 0
  } catch {
    return 0
  }
})()

/** How long since a look last found every message read; 0 when the last one did. */
let behind = 0
const started = Date.now()

/** One message's senders taken in; what goes wrong is the trouble of following. */
const heard = (e: Followed) =>
  takeSenders(seenOf(e), e.id).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        handled = e.seq
        setFailing("following", null)
      }),
    ),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        setFailing("following", why(cause))
      }),
    ),
  )

/**
 * The messages followed from the brain, each once in order, resuming after the last handled. Asked
 * before the host is there, or refused, the kit asks again when the host next connects.
 */
const following = Effect.gen(function* follow() {
  const host = yield* Host
  const context = yield* Effect.context<Effect.Services<ReturnType<typeof heard>>>()
  const handle = (e: Followed) => Effect.provideContext(heard(e), context)
  setFailing("following", yield* attempt(host.follow(FOLLOWS, handle)))
})

/** Every message in the brain: a record on a `comms/` stream with a sender, whatever its type. */
const MESSAGES: readonly Where[] = [
  { field: "payload.stream", op: "startsWith", value: "comms/" },
  { field: "payload.sender", op: "exists", value: true },
]

/**
 * How far behind the brain's messages it is: each one since the last look is read when it's of a
 * type followed and handled. One that isn't (a type no longer followed, a follow stalled) holds the
 * cursor, and `behind` grows from when a look last found them all read.
 */
const look = Effect.gen(function* looking() {
  const s = load()
  const { events, whole } = yield* brainEvents(MESSAGES, s.brain)
  let all = whole
  for (const e of events) {
    if (!(FOLLOWS as readonly string[]).includes(e.type) || e.seq > handled) {
      all = false
      break
    }
    s.brain = e.seq
  }
  const now = Date.now()
  if (all) {
    s.caughtUp = now
  }
  behind = all ? 0 : now - (s.caughtUp === 0 ? started : s.caughtUp)
  save(s)
  if (!whole) {
    yield* Effect.fail(new Error(CORE_AWAY))
  }
})

const sense = Effect.gen(function* sensing() {
  yield* retry
  yield* look
})

/** When a book whose push had errors is pushed again, though nothing changed. */
const pushAgain = new Map<"apple" | "google", number>()

/**
 * Google before its push: a core away is trouble that passes (tried again in a minute), and no
 * account connected is no trouble at all, only a note: Google is a book changes may go to, and the
 * connections list already says it's missing.
 */
const googleReady = Effect.map(Effect.result(googleConnected), (r) => {
  if (r._tag === "Failure") {
    return { ready: false, error: r.failure.message, note: null }
  }
  return r.success
    ? { ready: true, error: null, note: null }
    : { ready: false, error: null, note: "no Google account connected; not pushed" }
})

const outward = Effect.gen(function* pushing() {
  const log = yield* Log
  const head = (yield* log.snapshot).seq
  const moved = head > load().pushedThrough
  const now = Date.now()
  for (const t of ["apple", "google"] as const) {
    if (moved || (pushAgain.get(t) ?? Infinity) <= now) {
      const pre = t === "google" ? yield* googleReady : { ready: true, error: null, note: null }
      setNote(`push to ${t}`, pre.note)
      let error: string | null = pre.error
      if (pre.ready) {
        const exit = yield* Effect.exit(push(t, batchId(`push-${t}`)))
        if (exit._tag === "Failure") {
          error = why(exit.cause)
        } else if (load().imported[t] !== undefined) {
          error = several(exit.value.errors)
        }
      }
      setFailing(`push to ${t}`, error)
      if (error === null && pre.ready) {
        pushAgain.delete(t)
      } else if (error === null) {
        // Not connected yet: looked at again in a while, so what changed meanwhile goes once it is.
        pushAgain.set(t, now + 10 * MINUTE)
      } else {
        pushAgain.set(t, now + (error.includes(CORE_AWAY) ? MINUTE : 10 * MINUTE))
      }
    }
  }
  if (moved) {
    const s = load()
    s.pushedThrough = (yield* log.snapshot).seq
    save(s)
  }
})

const facts = Effect.gen(function* counting() {
  const log = yield* Log
  const people = yield* log.read(
    (db) =>
      db
        .query<{ n: number }, []>(
          "SELECT count(*) AS n FROM people WHERE merged_into IS NULL AND retired = 0",
        )
        .get()?.n ?? 0,
  )
  return { people, skipped: kept().length, behind_ms: behind }
})

/** How soon a loop whose task failed tries again, unless its interval is sooner. */
const AGAIN = Duration.minutes(1)

/**
 * A loop: `task` every `interval` until `done`, its failure the part's trouble, and a beat if
 * what's failing changed (`round`: the senders loop, whose beat is due every five minutes). A task
 * that failed is tried again a minute later, so a core that was briefly away isn't its trouble for
 * an interval.
 */
const every = <E, R>(
  part: string,
  task: Effect.Effect<unknown, E, R>,
  interval: Duration.Input,
  round = false,
  done = () => false,
) =>
  Effect.forkScoped(
    Effect.gen(function* running() {
      // periodic: the senders round is the heartbeat, with how far behind the followed messages
      // it is and the skipped tried again; the messages themselves come as the brain's events.
      // gap-filler: other extensions' `<name>.contact` events, hourly, as this extension follows
      // only the message types it was granted; and a book's first import until it's in (Apple's
      // permission and Google's connection reach it by no event), then never again.
      while (!done()) {
        const error = yield* attempt(task)
        setFailing(part, error)
        setFailing("skipped", keptLine())
        yield* beat(round, facts)
        const wait = Duration.fromInputUnsafe(interval)
        yield* Effect.sleep(error === null ? wait : Duration.min(wait, AGAIN))
      }
    }),
  )

/** The push: the log's changes wake it (a burst at once), and a failed push is tried when due. */
const pushing = Effect.gen(function* pushes() {
  const log = yield* Log
  const nudges = yield* Queue.sliding<null>(1)
  const from = (yield* log.snapshot).seq
  yield* Effect.forkScoped(
    log.changes(from).pipe(
      Stream.debounce("5 seconds"),
      Stream.runForEach(() => Queue.offer(nudges, null)),
    ),
  )
  for (;;) {
    const error = yield* attempt(outward)
    setFailing("push", error)
    setFailing("skipped", keptLine())
    yield* beat(false, facts)
    const due = error === null ? Math.min(...pushAgain.values()) : Date.now() + MINUTE
    const next = Queue.take(nudges)
    // gap-filler: a push that failed, or a Google account not yet connected (its connection comes
    // by no event this extension may follow), is tried again when due; a change wakes it at once.
    yield* Number.isFinite(due)
      ? next.pipe(Effect.timeoutOption(Math.max(0, due - Date.now())))
      : next
  }
})

const booksIn = () => {
  const { imported } = load()
  return imported.apple !== undefined && imported.google !== undefined
}

/**
 * The log forwarded, and, unless CONTACTS_LOOPS=0: senders as their messages come; what was skipped
 * and how far behind the messages it is every 5 minutes, with the heartbeat; other sources every
 * hour; a book not yet imported every 10 minutes (Google once it's connected); changes out as the
 * log moves.
 */
export const background = Layer.effectDiscard(
  Effect.gen(function* starting() {
    tokensThrough(yield* Host)
    yield* Effect.forkScoped(forwarding)
    if (process.env.CONTACTS_LOOPS === "0") {
      return
    }
    yield* Effect.forkScoped(following)
    yield* every("senders", sense, "5 minutes", true)
    yield* every("other sources", importOffered("keys"), "1 hour")
    yield* every("books", importBooks(false, false), "10 minutes", false, booksIn)
    yield* Effect.forkScoped(pushing)
  }),
)
