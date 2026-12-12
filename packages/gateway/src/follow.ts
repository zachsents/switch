// An extension's follows of the brain's events (`switch/follow`), over one session of it: each
// type it follows is sent from where it asked (`after`, the seq of the last it handled) or from
// where the relay has got to, never from where another follow of the same session asked.
//
// Dec 11: an extension follows for all of its parts over one session. One part followed courier
// events after the last it had handled, hours before; the relay caught up from there and counted
// itself only as far as the last event it sent (none since). Each follow after it (printers, texts,
// mail) started from that seq, so every restart of the extension sent them hours of old events: 65
// of a printer's at once, whose old progress put a paused print back to running and closed its
// card. Where the relay got to is now every event it read, sent or not, and an `after` holds only
// for the types asked with it.
import { Effect, FiberMap, Stream } from "effect"
import type { Scope } from "effect"
import type { StoredEvent } from "@switch/brain"

/** Whether `name` is among `declared`, each a type or a prefix ending in `*`. */
export const allowed = (declared: readonly string[], name: string) =>
  declared.some((d) => (d.endsWith("*") ? name.startsWith(d.slice(0, -1)) : d === name))

export interface FollowsShape {
  /** Follows `types` too, from after `after` when given, else from now: every type it follows. */
  readonly follow: (types: readonly string[], after?: number) => readonly string[]
}

/**
 * One session's follows: `changes(after)` is the brain's events after a seq, then each as it
 * comes; `head` the newest when the session began, where a follow without `after` starts; `send`
 * one event to the extension.
 */
export const followsOf = (
  changes: (after: number) => Stream.Stream<StoredEvent>,
  head: number,
  send: (e: StoredEvent) => Promise<void>,
): Effect.Effect<FollowsShape, never, Scope.Scope> =>
  Effect.gen(function* following() {
    /** Each type (or prefix) it follows, with the seq after which its events are sent. */
    const from = new Map<string, number>()
    /** The newest event the relay has read, sent or not: everything up to it is done. */
    let read = head
    const relaying = yield* FiberMap.makeRuntime<never, "follow">()
    const wanted = (e: StoredEvent) =>
      [...from].some(([t, after]) => e.seq > after && allowed([t], e.type))
    const relay = (start: number) =>
      changes(start).pipe(
        Stream.runForEach((e) =>
          Effect.promise(async () => {
            const sending = wanted(e)
            // Counted before it goes: a follow that lands while it's on its way doesn't send it again.
            read = Math.max(read, e.seq)
            if (sending) {
              await send(e)
            }
          }),
        ),
      )
    return {
      follow: (types, after) => {
        // What it followed already was read up to `read`: on from there.
        for (const [t, was] of from) {
          from.set(t, Math.max(was, read))
        }
        for (const t of types) {
          from.set(t, after ?? read)
        }
        if (from.size === 0) {
          return []
        }
        relaying("follow", relay(Math.min(...from.values())))
        return [...from.keys()]
      },
    }
  })
