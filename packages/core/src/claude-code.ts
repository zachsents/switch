// The models' "turn" role on the real session runner: one Claude Code turn in a thread of its own,
// with restricted native tools and no Switch tools, closed when it ends. With no login linked in
// at all (the machines linking back after the core restarts), it waits for one (ridingThrough).
import { carriedOn, Sessions } from "@switch/agent"
import type { NoHost, SessionsShape } from "@switch/agent"
import { Brain, completionThread, defineRead } from "@switch/brain"
import { ClaudeCode, ModelError, OnServer } from "@switch/models"
import { Context, Data, Deferred, Effect, Layer } from "effect"
import { COUNTED } from "./errors.ts"
import { fallbacks } from "./preread.ts"
import { profilesState } from "./profiles.ts"

/**
 * Sessions, once they're up. Memory, triage and the report read sit below Sessions (its launch
 * reads them), so their subscription roles reach it through this.
 */
export class LateSessions extends Context.Service<LateSessions, Deferred.Deferred<SessionsShape>>()(
  "switch/LateSessions",
) {
  static readonly layer = Layer.effect(LateSessions, Deferred.make<SessionsShape>())
  /** Hands Sessions over once built. */
  static readonly fill = Layer.effectDiscard(
    Effect.gen(function* filling() {
      yield* Deferred.succeed(yield* LateSessions, yield* Sessions)
    }),
  )
}

/** How long a completion waits for a login to link in when there's none at all. */
export const HOST_WAIT_MS = 90_000

export interface Waits {
  readonly forMs?: number
  /** The first wait; each next one doubles, to at most 5 s (default 500 ms). */
  readonly firstWaitMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Effect.Effect<void>
}

/**
 * `attempt` again while it finds no login linked in at all (not one at its limit: that won't
 * lift in seconds), for up to HOST_WAIT_MS: a core restarting drops every host's link, and they
 * link back within seconds, so a background completion (a judge, reflection, triage) in that gap
 * rides through it. Then the NoHost of the last try.
 */
export const ridingThrough = <A, E, R>(
  attempt: Effect.Effect<A, E | NoHost, R>,
  w: Waits = {},
): Effect.Effect<A, E | NoHost, R> => {
  const now = w.now ?? Date.now
  const sleep = w.sleep ?? ((ms: number) => Effect.sleep(ms))
  const until = now() + (w.forMs ?? HOST_WAIT_MS)
  const trying = (wait: number): Effect.Effect<A, E | NoHost, R> =>
    attempt.pipe(
      Effect.catchIf(
        (e): e is NoHost =>
          typeof e === "object" && e !== null && "_tag" in e && e._tag === "NoHost",
        (e) => {
          const left = until - now()
          if (e.limited || left <= 0) {
            return Effect.fail(e)
          }
          return sleep(Math.min(wait, left)).pipe(Effect.andThen(trying(Math.min(wait * 2, 5000))))
        },
      ),
    )
  return trying(w.firstWaitMs ?? 500)
}

/**
 * A completion's turn cut off from outside (its machine gone, its login at its limit), not on its
 * own merits: it runs once more on a fresh thread, where a host can take it.
 */
export class Cut extends Data.TaggedError("Cut")<{ readonly reason: string }> {}

/** How many times a cut completion runs again before its cut is its failure. */
export const CUT_AGAIN = 1

/** `attempt` again on a Cut, at most CUT_AGAIN times; then the cut fails as a ModelError. */
export const againIfCut = <A, E, R>(
  attempt: Effect.Effect<A, E | Cut, R>,
  left = CUT_AGAIN,
): Effect.Effect<A, E | ModelError, R> =>
  attempt.pipe(
    Effect.catchIf(
      (e): e is Cut => e instanceof Cut,
      (cut) =>
        left > 0
          ? againIfCut(attempt, left - 1)
          : Effect.fail(new ModelError({ reason: cut.reason })),
    ),
  )

/**
 * Completions, and those that found no login linked in even after waiting: one such is handled
 * (its caller falls back), counted here, and an error only when most in a window do.
 */
const hostless = fallbacks()

/** The profiles and the catalog: which accounts a completion may run on. */
const profilesRead = defineRead("core/claude-code/profiles", profilesState)

export const claudeCodeLayer = Layer.effect(
  ClaudeCode,
  Effect.gen(function* making() {
    const late = yield* LateSessions
    const brain = yield* Brain
    return {
      run: (request: {
        readonly model: string
        readonly account?: string
        readonly system: string
        readonly prompt: string
        readonly effort?: "low"
      }) =>
        Effect.gen(function* running() {
          const sessions = yield* Deferred.await(late)
          const onServer = yield* OnServer
          // Each try its own thread: one that found no host never started.
          const once = Effect.suspend(() => {
            const thread = completionThread()
            return Effect.gen(function* completing() {
              const split = request.model.indexOf(":")
              const provider = request.model.slice(0, split)
              const model = request.model.slice(split + 1)
              const catalog = yield* brain.read(profilesRead)
              const eligibleAccounts = new Set(
                catalog.accounts
                  .filter(
                    (account) =>
                      account.available &&
                      account.completion === true &&
                      account.provider === provider &&
                      account.models.includes(model),
                  )
                  .map((account) => account.host),
              )
              const turn = yield* sessions.send(
                thread,
                `<instructions>\n${request.system}\n</instructions>\n\n${request.prompt}`,
                {
                  title: "Completion",
                  model: request.model,
                  ...(request.effort === undefined ? {} : { effort: request.effort }),
                  ...(request.account === undefined ? {} : { account: request.account }),
                  permissions: { tools: [], mode: "dontAsk", delegate: false },
                  once: true,
                  eligibleAccounts,
                  onServer,
                },
              )
              const end = yield* sessions.ended(turn)
              const reason = `Subscription ${end.status}: ${end.result}`
              if (carriedOn(end)) {
                return yield* new Cut({ reason })
              }
              if (end.status !== "done") {
                return yield* new ModelError({ reason })
              }
              return { text: end.result, ms: end.ms, cost: end.costUsd }
            }).pipe(Effect.onInterrupt(() => Effect.ignore(sessions.interrupt(thread))))
          })
          return yield* againIfCut(ridingThrough(once)).pipe(
            Effect.tap(() => Effect.sync(() => hostless.add(false))),
            Effect.tapError((e) => {
              if (typeof e !== "object" || e === null || !("_tag" in e) || e._tag !== "NoHost") {
                return Effect.void
              }
              if (e.limited) {
                return Effect.void
              }
              const tally = hostless.add(true)
              return tally.report
                ? Effect.logError(
                    `Completions keep finding no login linked in: ${String(tally.late)} of ${String(tally.picks)} in 10 min, each after waiting ${String(HOST_WAIT_MS / 1000)} s`,
                  )
                : Effect.void
            }),
          )
        }).pipe(
          Effect.catchDefect(() =>
            Effect.fail(new ModelError({ reason: "Subscription completion failed" })),
          ),
          Effect.catchTags({
            NoHost: (e) =>
              Effect.fail(
                new ModelError({
                  reason: e.limited
                    ? "Every login is at its limit"
                    : `No login is linked in (waited ${String(HOST_WAIT_MS / 1000)} s) ${COUNTED}`,
                }),
              ),
            Rejected: (r) => Effect.fail(new ModelError({ reason: r.reason })),
          }),
        ),
    }
  }),
)
