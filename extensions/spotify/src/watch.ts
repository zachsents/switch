// Playback events from polling each connected account's player, since the Web API pushes nothing:
// every 5 seconds while
// something plays, every 10 otherwise (paused, nothing playing), every minute while it can't read
// it (not connected, offline), and as long as Spotify asks after a 429. A call that changes the player (from the agent or the widget) has it
// read again half a second and two seconds later, once Spotify has caught up. The first reading
// only sets where things stand. A heartbeat every 5 minutes from this loop, and at once when what's
// failing changes: one for all the accounts, saying each's own. A single read that fails for a moment
// (a 5xx, a reset) is logged and kept on the beat, not failing, until it repeats (blip.ts). Accounts connected or gone are
// found within a minute.
import { Cause, Effect, Exit, Fiber, Layer, Option, Queue, Scope } from "effect"
import { AppEvents, Host } from "switch-ext-kit"

import { CurrentAccount, Spotify } from "./api.ts"
import { afterFailure } from "./blip.ts"
import { SpotifyError } from "./error.ts"
import { DeviceChanged, Heartbeat, Paused, Playing, Seeked, Started } from "./events.ts"
import { playback } from "./player.ts"
import type { Playback } from "./player.ts"

const PLAYING_MS = 5000
/** Paused or nothing playing: soon enough that playing from another app shows within seconds. */
const IDLE_MS = 10_000
const FAILED_MS = 60_000
/** How long until the next reading, as things stand. */
export const untilNext = (playing: boolean) => (playing ? PLAYING_MS : IDLE_MS)
/** After a change: when to read again, then again. */
const SOON_MS = [500, 1500]
/** How far off where it should be is a jump, not drift. */
const JUMP_MS = 3000
const BEAT_MS = 5 * 60_000

/** What's wrong with reading the player, in one line. */
const problemOf = (e: unknown) => {
  if (!(e instanceof SpotifyError)) {
    return `Can't read the player: ${e instanceof Error ? e.message : String(e)}`
  }
  if (e.status === 401 || e.status === 0) {
    return `Can't read the player: ${e.message}`
  }
  return `Can't read the player: ${e.message} (${e.status})`
}

/** Where it should be now, had it played on since `last` was read `ms` ago. */
export const jumped = (last: Playback, now: Playback, ms: number) => {
  if (
    now.item === null ||
    now.item.uri !== last.item?.uri ||
    typeof now.progress_ms !== "number" ||
    typeof last.progress_ms !== "number"
  ) {
    return false
  }
  const expected = last.progress_ms + (last.playing ? ms : 0)
  return Math.abs(now.progress_ms - expected) > JUMP_MS
}

/** What changed between two readings `ms` apart, as events. */
export const changes = (account: string, last: Playback, now: Playback, ms: number) => [
  ...(now.item !== null && now.item.uri !== last.item?.uri
    ? [Playing.make({ account, item: now.item, device: now.device, context: now.context })]
    : []),
  ...(now.playing && !last.playing
    ? [Started.make({ account, item: now.item, device: now.device })]
    : []),
  ...(!now.playing && last.playing
    ? [Paused.make({ account, item: last.item, device: last.device })]
    : []),
  ...(now.device !== null && now.device.id !== last.device?.id
    ? [DeviceChanged.make({ account, device: now.device, from: last.device })]
    : []),
  ...(now.item !== null && now.progress_ms !== null && jumped(last, now, ms)
    ? [Seeked.make({ account, item: now.item, progress_ms: now.progress_ms })]
    : []),
]

/** What one account's polling loop knows, for the heartbeat. */
interface Standing {
  last: Playback | null
  failing: string | null
  /** The last read that failed as a blip (see blip.ts), until a read works. */
  missed: string | null
  /** Blips in a row. */
  blips: number
}

export const watching = Layer.effectDiscard(
  Effect.forkScoped(
    Effect.gen(function* polling() {
      const events = yield* AppEvents
      const spotify = yield* Spotify
      const scope = yield* Scope.Scope
      const emit = (draft: Parameters<typeof events.emit>[0]) =>
        Effect.ignore(events.emit(draft), { log: "Warn" })
      const standing = new Map<string, Standing>()
      /** Why no account can be read at all (none connected, the host not answering). */
      let unlisted: string | null = null
      let failing: string | null = null
      let missed: string | null = null
      let beatAt = 0
      /** What's failing across the accounts, in one line, or null. */
      const problem = () => {
        if (unlisted !== null) {
          return unlisted
        }
        if (standing.size === 0) {
          return "Can't read the player: Spotify isn't connected"
        }
        const bad = [...standing].flatMap(([account, s]) =>
          s.failing === null ? [] : [standing.size === 1 ? s.failing : `${account}: ${s.failing}`],
        )
        return bad.length === 0 ? null : bad.join("; ")
      }
      /** The reads that failed for a moment, not yet failing, in one line, or null. */
      const blip = () => {
        const all = [...standing].flatMap(([account, s]) =>
          s.missed === null ? [] : [standing.size === 1 ? s.missed : `${account}: ${s.missed}`],
        )
        return all.length === 0 ? null : all.join("; ")
      }
      /** A heartbeat when what's failing or missed changed, or the last is 5 minutes old. */
      const beat = () =>
        Effect.gen(function* beating() {
          const now = problem()
          const miss = blip()
          const at = Date.now()
          if (now === failing && miss === missed && at - beatAt < BEAT_MS) {
            return
          }
          failing = now
          missed = miss
          beatAt = at
          const each = [...standing].map(([account, s]) => ({
            account,
            failing: s.failing,
            ...(s.missed === null ? {} : { missed: s.missed }),
            playing: s.last?.playing === true,
            device: s.last?.device?.name ?? null,
          }))
          const playing = each.find((e) => e.playing)
          yield* emit(
            Heartbeat.make({
              entity: "sense:spotify",
              summary:
                now ??
                `${playing === undefined ? "Not playing" : "Playing"}${miss === null ? "" : ` (missed one read: ${miss})`}`,
              facts: {
                failing: now,
                playing: playing !== undefined,
                device: (playing ?? each.find((e) => e.device !== null))?.device ?? null,
                accounts: each,
              },
            }),
          )
        })
      // gap-filler: Spotify's Web API pushes nothing about playback (no webhook, no socket), and the
      // desktop app's own notice covers only the player on this Mac, not a phone or a speaker; so
      // each account's player is read every 5 s while playing, 10 s otherwise, a minute while
      // failing, and at once after a call here changes it (spotify.changed).
      const follow = (account: string, own: Standing) =>
        Effect.gen(function* following() {
          let lastAt = 0
          let soon: number[] = []
          // gap-filler: Spotify pushes nothing about playback (see above); woken early by spotify.changed
          for (;;) {
            const read = yield* Effect.exit(
              Effect.provideService(playback, CurrentAccount, account),
            )
            if (Exit.isFailure(read)) {
              const error = Cause.squash(read.cause)
              const after = afterFailure(error, problemOf(error), own.blips)
              own.failing = after.failing
              own.missed = after.missed
              own.blips = after.blips
              if (after.missed !== null) {
                yield* Effect.logWarning(
                  `${account}: ${after.missed} (once; failing if it repeats)`,
                )
              }
              yield* beat()
              const asked = error instanceof SpotifyError ? error.retryAfter : undefined
              // A long wait Spotify asks for still beats every 5 minutes.
              let left = asked === undefined ? FAILED_MS : asked * 1000
              while (left > 0) {
                const step = Math.min(left, BEAT_MS)
                yield* Effect.sleep(step)
                left -= step
                yield* beat()
              }
              continue
            }
            const now = read.value
            const at = Date.now()
            for (const draft of own.last === null
              ? []
              : changes(account, own.last, now, at - lastAt)) {
              yield* emit(draft)
            }
            own.last = now
            own.failing = null
            own.missed = null
            own.blips = 0
            lastAt = at
            yield* beat()
            const [next, ...rest] = soon
            soon = rest
            const wait = Effect.sleep(next ?? untilNext(now.playing))
            const changed = yield* Effect.raceFirst(
              Effect.as(wait, false),
              Effect.as(spotify.changed(account), true),
            )
            if (changed) {
              const [first = 0, ...after] = SOON_MS
              soon = after
              yield* Effect.sleep(first)
            }
          }
        })
      // Accounts come and go: each connected one has its loop, listed again when a Spotify account
      // is connected or removed (connection events), and a minute after a listing that failed.
      const loops = new Map<string, Fiber.Fiber<never>>()
      const relist = yield* Queue.sliding<true>(1)
      const host = yield* Effect.serviceOption(Host)
      if (Option.isSome(host)) {
        yield* Effect.forkIn(
          Effect.ignore(
            host.value.follow(["connection.added", "connection.removed"], (e) => {
              const p = (e.payload ?? {}) as { readonly provider?: unknown; readonly id?: unknown }
              return p.provider === "spotify" ||
                (typeof p.id === "string" && p.id.startsWith("spotify:"))
                ? Effect.asVoid(Queue.offer(relist, true))
                : Effect.void
            }),
          ),
          scope,
        )
      }
      // gap-filler: only the backoff after a failed listing is on a clock (the host says nothing when it
      // can list again); otherwise it waits on connection events.
      for (;;) {
        const listed = yield* Effect.exit(spotify.accounts)
        if (Exit.isFailure(listed)) {
          unlisted = problemOf(Cause.squash(listed.cause))
        } else {
          unlisted = null
          for (const account of listed.value) {
            if (!loops.has(account)) {
              const own: Standing = { last: null, failing: null, missed: null, blips: 0 }
              standing.set(account, own)
              loops.set(account, yield* Effect.forkIn(follow(account, own), scope))
            }
          }
          for (const [account, fiber] of loops) {
            if (!listed.value.includes(account)) {
              loops.delete(account)
              standing.delete(account)
              yield* Fiber.interrupt(fiber)
            }
          }
        }
        yield* beat()
        // A listing that failed is tried again a minute on (a backoff), else on the next connection event.
        yield* unlisted === null
          ? Queue.take(relist)
          : Effect.raceFirst(Effect.sleep(FAILED_MS), Queue.take(relist))
      }
    }),
  ),
)
