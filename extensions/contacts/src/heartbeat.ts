// Whether the sense works: `contacts.heartbeat`, beaten by the senders loop itself, so it stops
// when that loop does. Every five minutes, and at once when what's failing changes or it falls
// behind the brain's messages or catches up.
import { AppEvents, defineEvent } from "switch-ext-kit"
import { Cause, Effect, Schema } from "effect"

const EVERY = 5 * 60_000
/** A round's own time: a beat due within this is beaten now. */
const SLACK = 30_000
const LINE = 300

export const Heartbeat = defineEvent(
  "contacts.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:contacts"),
    summary: Schema.String,
    facts: Schema.Struct({
      /** What's wrong now, in one line; null when nothing is. */
      failing: Schema.NullOr(Schema.String),
      /** What's off but not trouble (an optional book not connected), in one line; null when nothing. */
      last_error: Schema.optional(Schema.NullOr(Schema.String)),
      people: Schema.Finite,
      /** Records and events not taken in or sent on, each tried again the next round. */
      skipped: Schema.Finite,
      /** 0 when its last look found every message read, else how long since one did. */
      behind_ms: Schema.Finite,
    }),
  }),
)

export type Facts = Omit<(typeof Heartbeat.payload.Type)["facts"], "failing" | "last_error">

export const oneLine = (s: string) => {
  const flat = s.replaceAll(/\s+/gu, " ").trim()
  return flat.length > LINE ? `${flat.slice(0, LINE - 1)}…` : flat
}

/** What failed, as one line. */
export const why = (cause: Cause.Cause<unknown>) => {
  const e = Cause.squash(cause)
  return oneLine(e instanceof Error ? e.message : String(e))
}

/** Runs `effect`, defects and all: null when it worked, else its error as one line. */
export const attempt = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => (exit._tag === "Success" ? null : why(exit.cause)))

/** What the kit says when no host linked in within its 30 s wait (a deploy restarting the core or host). */
export const NO_HOST = "No host connected"

/** How long a part rides out a host that isn't there yet before that's its trouble. */
const GRACE_MS = 90_000

/**
 * `first`'s error as one line, null when it worked; but when it's that no host was there (a core
 * or host restarting, whose link comes back within a minute), `again` is asked with backoff until
 * a host answers or `graceMs` has passed, and only what that ends on is the trouble.
 */
export const throughRestart = <E1, R1, E2, R2>(
  first: Effect.Effect<unknown, E1, R1>,
  again: Effect.Effect<unknown, E2, R2>,
  graceMs = GRACE_MS,
  pauseMs = 1000,
) =>
  Effect.gen(function* riding() {
    const until = Date.now() + graceMs
    let error = yield* attempt(first)
    let pause = pauseMs
    while (error === NO_HOST && Date.now() < until) {
      yield* Effect.sleep(Math.max(0, Math.min(pause, until - Date.now())))
      pause *= 2
      error = yield* attempt(
        again.pipe(
          Effect.timeoutOrElse({
            duration: Math.max(0, until - Date.now()),
            orElse: () => Effect.fail(new Error(NO_HOST)),
          }),
        ),
      )
    }
    return error
  })

/** Several failures as one line: how many, and the first. */
export const several = (errors: readonly string[]) => {
  const [first] = errors
  if (first === undefined) {
    return null
  }
  return errors.length === 1 ? first : `${errors.length} failed; ${first}`
}

const parts = new Map<string, string>()
const notes = new Map<string, string>()
let told: string | null | undefined
let toldNote: string | null | undefined
let toldBehind = false
let at = 0

const failing = () =>
  parts.size === 0 ? null : [...parts].map(([part, error]) => `${part}: ${error}`).join("; ")

const noted = () =>
  notes.size === 0 ? null : [...notes].map(([part, note]) => `${part}: ${note}`).join("; ")

/** What's off with a part that isn't trouble (the heartbeat's last_error); null: nothing. */
export const setNote = (part: string, note: string | null) => {
  if (note === null) {
    notes.delete(part)
  } else {
    notes.set(part, oneLine(note))
  }
}

/** A part's trouble now; null: it works. */
export const setFailing = (part: string, error: string | null) => {
  if (error === null) {
    parts.delete(part)
  } else {
    parts.set(part, oneLine(error))
  }
}

/** Beats when one is due (`round`: the senders loop calling) or what's failing changed. */
export const beat = <E, R>(round: boolean, facts: Effect.Effect<Facts, E, R>) =>
  Effect.gen(function* beating() {
    const now = Date.now()
    const f = failing()
    const n = noted()
    const known = yield* facts
    const late = known.behind_ms > 0
    if (
      f === told &&
      n === toldNote &&
      late === toldBehind &&
      !(round && now - at >= EVERY - SLACK)
    ) {
      return
    }
    const events = yield* AppEvents
    const summary =
      parts.size === 0 ? `${known.people} people` : `failing: ${[...parts.keys()].join(", ")}`
    yield* events.emit(
      Heartbeat.make({
        entity: "sense:contacts",
        summary,
        facts: { failing: f, last_error: n, ...known },
      }),
    )
    told = f
    toldNote = n
    toldBehind = late
    // Only the senders loop's own beats set when the next is due, so one on a change never
    // pushes it back.
    if (round) {
      at = now
    }
  }).pipe(Effect.ignore({ log: "Warn" }))
