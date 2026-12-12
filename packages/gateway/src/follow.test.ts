// Dec 11: every restart of an extension that follows for several parts of it over one session
// sent them hours of old events, because one part's `after` (the last it handled) became where every
// later follow started. Each follow starts from its own `after`, or from where the relay has got to.
import { expect, test } from "bun:test"
import { Effect, PubSub, Stream } from "effect"
import type { StoredEvent } from "@switch/brain"
import { EventId } from "@switch/brain"

import { followsOf } from "./follow.ts"

const event = (seq: number, type: string): StoredEvent => ({
  seq,
  id: EventId.make(`e${seq}`),
  time: seq,
  type,
  v: 1,
  source: "test",
  payload: {},
})

/** A brain's log as `changes` reads it: what's there after a seq, then each one appended. */
const log = Effect.gen(function* logging() {
  const rows: StoredEvent[] = []
  const live = yield* PubSub.unbounded<StoredEvent>()
  const changes = (after: number) =>
    Stream.unwrap(
      Effect.gen(function* subscribing() {
        const subscription = yield* PubSub.subscribe(live)
        const high = Math.max(rows.at(-1)?.seq ?? 0, after)
        return Stream.concat(
          Stream.fromIterable(rows.filter((r) => r.seq > after && r.seq <= high)),
          Stream.fromSubscription(subscription).pipe(Stream.filter((e) => e.seq > high)),
        )
      }),
    )
  const append = (type: string) =>
    Effect.gen(function* appending() {
      const e = event((rows.at(-1)?.seq ?? 0) + 1, type)
      rows.push(e)
      yield* PubSub.publish(live, e)
      return e
    })
  const head = () => rows.at(-1)?.seq ?? 0
  return { changes, append, head }
})

const settle = Effect.promise(async () => {
  await Bun.sleep(20)
})

/** One session of an extension: what it was sent. */
const session = (l: Effect.Success<typeof log>) =>
  Effect.gen(function* linking() {
    const got: StoredEvent[] = []
    const f = yield* followsOf(l.changes, l.head(), async (e) => {
      got.push(e)
      await Promise.resolve()
    })
    return { follow: f.follow, got }
  })

test("a restarted extension gets no events it was sent before, whatever another part asked after", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* restarting() {
        const l = yield* log
        // The day before the restart: a courier event its orders part handled, then a print's progress.
        yield* l.append("uber-courier.uber_courier")
        const handled = l.head()
        for (let i = 0; i < 65; i += 1) {
          yield* l.append("printers.job_progress")
          yield* l.append("texts.message")
        }
        // Its first run follows and hears what comes.
        yield* Effect.scoped(
          Effect.gen(function* firstRun() {
            const first = yield* session(l)
            first.follow(["printers.job_progress"])
            yield* settle
            yield* l.append("printers.job_progress")
            yield* settle
            expect(first.got.map((e) => e.seq)).toEqual([l.head()])
          }),
        )
        // Restarted cold: one part follows after the last it handled, then the others from now.
        const next = yield* session(l)
        next.follow(["uber-courier.uber_courier"], handled)
        yield* settle
        next.follow(["printers.job_progress"])
        next.follow(["texts.message"])
        yield* settle
        expect(next.got).toEqual([])
        // What comes after the restart, it gets once each.
        const fresh = yield* l.append("printers.job_progress")
        const courier = yield* l.append("uber-courier.uber_courier")
        const text = yield* l.append("texts.message")
        yield* settle
        expect(next.got.map((e) => e.seq)).toEqual([fresh.seq, courier.seq, text.seq])
      }),
    ),
  )
})

test("a follow with after gets that type's events after it, and only that type's", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* catchingUp() {
        const l = yield* log
        const handled = (yield* l.append("texts.message")).seq
        const missed = yield* l.append("texts.message")
        yield* l.append("printers.job_progress")
        const s = yield* session(l)
        s.follow(["printers.*"])
        s.follow(["texts.message"], handled)
        yield* settle
        expect(s.got.map((e) => e.seq)).toEqual([missed.seq])
      }),
    ),
  )
})
