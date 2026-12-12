// npm, signed in from anywhere: `signin_link` gives a link that stays good (this extension's own
// address); each tap opens a fresh npm web sign-in, and once the user approves it, its token goes in
// this machine's ~/.npmrc. Its heartbeat says whom npm takes this machine for.
import { existsSync, readFileSync } from "node:fs"
import { Context, Effect, FiberSet, Layer, Ref, Schema, Semaphore } from "effect"
import { AppEvents, defineApp, defineEvent, tool, writeFileAtomic } from "switch-ext-kit"
import type { AppEventsService } from "switch-ext-kit"

import { hookUrl, webhook } from "./hooks/hooks.ts"
import type { Reply } from "./hooks/hooks.ts"
import { done, idOf, npmrc, open, tokenIn, whoami, withToken } from "./npm.ts"
import type { Session } from "./npm.ts"

/** Every this often, as its manifest's `heartbeat` promises. */
const BEAT = 5 * 60_000
/** A tap within this long of the last reuses its sign-in; npm's last a few minutes. */
const FRESH = 90_000
/** The most it waits on one sign-in. */
const AT_MOST = 15 * 60_000
/** Whom a sign-in must be, once a link was asked for with `user`. */
const EXPECT_FILE = "expect.json"

export const SignedIn = defineEvent("npm.signed_in", 1, Schema.Struct({ user: Schema.String }))

/**
 * A sign-in as npm answers this extension, so a check reads its view, never asks npm itself:
 * opened (a tap), waiting (npm's first "not yet"), approved (its token kept), ended (unapproved:
 * npm's status, or `refused` for another account than asked).
 */
export const SignIn = defineEvent(
  "npm.signin",
  1,
  Schema.Struct({
    entity: Schema.String,
    state: Schema.Literals(["opened", "waiting", "approved", "ended"]),
    status: Schema.NullOr(Schema.Finite),
    why: Schema.NullOr(Schema.String),
  }),
)

export const Heartbeat = defineEvent(
  "npm.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:npm"),
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      signed_in: Schema.Boolean,
      user: Schema.NullOr(Schema.String),
    }),
  }),
)

const expected = (): string | null => {
  if (!existsSync(EXPECT_FILE)) {
    return null
  }
  const v: unknown = JSON.parse(readFileSync(EXPECT_FILE, "utf-8"))
  return typeof v === "object" && v !== null && "user" in v && typeof v.user === "string"
    ? v.user
    : null
}

export class Npm extends Context.Service<
  Npm,
  {
    /** Whom this machine's npm config signs in as, null for no one. */
    readonly user: Effect.Effect<string | null>
    /** A tap on the link: a sign-in to approve, fresh unless one just opened. */
    readonly tapped: Effect.Effect<Session, Error>
  }
>()("npm/Npm") {
  static readonly layer: Layer.Layer<Npm, never, AppEventsService> = Layer.effect(
    Npm,
    Effect.gen(function* making() {
      const events = yield* AppEvents
      const waiting = yield* FiberSet.make()
      const last = yield* Ref.make<Session | null>(null)
      // One tap at a time, so taps at once (a link's preview and the open itself) share a sign-in.
      const one = yield* Semaphore.make(1)
      const said = (
        session: Session,
        state: "opened" | "waiting" | "approved" | "ended",
        status: number | null = null,
        why: string | null = null,
      ) =>
        Effect.ignore(
          events.emit(SignIn.make({ entity: `npm-signin:${idOf(session)}`, state, status, why })),
          { log: "Warn" },
        )
      const user = Effect.promise(async () => {
        const token = tokenIn(npmrc())
        return token === null ? null : await whoami(token).catch(() => null)
      })
      const beat = Effect.gen(function* beating() {
        const who = yield* user
        yield* events.emit(
          Heartbeat.make({
            entity: "sense:npm",
            summary: who === null ? "not signed in" : `signed in as ${who}`,
            facts: { failing: null, signed_in: who !== null, user: who },
          }),
        )
      })
      /** Waits on `session` until npm answers it, and keeps its token if it's whom it should be. */
      const finish = (session: Session) =>
        Effect.gen(function* finishing() {
          let heard = false
          // timer: npm's retry-after on each answer, until it's approved, gone, or AT_MOST passed.
          while (Date.now() - session.at < AT_MOST) {
            const now = yield* Effect.promise(async () => await done(session).catch(() => null))
            if (now === null) {
              yield* Effect.sleep("10 seconds")
              continue
            }
            if (now.kind === "waiting") {
              if (!heard) {
                heard = true
                yield* said(session, "waiting", 202)
              }
              yield* Effect.sleep(`${now.ms} millis`)
              continue
            }
            if (now.kind === "gone") {
              yield* said(session, "ended", now.status, "npm no longer knows it")
              return
            }
            const who = yield* Effect.promise(async () => await whoami(now.token).catch(() => null))
            const want = expected()
            if (who === null || (want !== null && who !== want)) {
              yield* said(
                session,
                "ended",
                null,
                `refused: signed in as ${who ?? "no one"}, not ${want ?? "anyone"}`,
              )
              return
            }
            const file = npmrc()
            const was = existsSync(file) ? readFileSync(file, "utf-8") : ""
            yield* Effect.sync(() => {
              writeFileAtomic(file, withToken(was, now.token), 0o600)
            })
            yield* said(session, "approved")
            yield* Effect.ignore(events.emit(SignedIn.make({ user: who })))
            yield* Effect.ignore(beat)
            return
          }
          yield* said(session, "ended", null, "not approved in time")
        })
      yield* Effect.forkScoped(
        // periodic: the heartbeat its manifest promises, saying whom npm takes this machine for.
        Effect.forever(
          Effect.andThen(Effect.ignore(beat, { log: "Warn" }), Effect.sleep(`${BEAT} millis`)),
        ),
      )
      return {
        user,
        tapped: one.withPermits(1)(
          Effect.gen(function* tapping() {
            const was = yield* Ref.get(last)
            if (was !== null && Date.now() - was.at < FRESH) {
              return was
            }
            const session = yield* Effect.tryPromise({
              try: async () => await open(),
              catch: (e) => (e instanceof Error ? e : new Error(String(e))),
            })
            yield* Ref.set(last, session)
            yield* said(session, "opened")
            yield* FiberSet.run(waiting, finish(session))
            return session
          }),
        ),
      }
    }),
  )
}

const page = (url: string) =>
  `<!doctype html><meta name="viewport" content="width=device-width"><title>npm sign-in</title><p><a href="${url}">Sign in to npm</a></p>`

const signinLink = tool(
  "signin_link",
  {
    description:
      "A link that signs this machine in to npm from any browser, the user's phone too, and stays good: each open starts a fresh npm web sign-in (theirs to approve, with their security key), and once approved its token goes in this machine's ~/.npmrc, for publishing from here (npm.signed_in says it's done). user: the npm account it must be; a sign-in as anyone else isn't kept. Says whom npm takes this machine for now.",
    closed: true,
    input: Schema.Struct({ user: Schema.optionalKey(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* linking() {
      const npm = yield* Npm
      const link = hookUrl()
      if (link === null) {
        return yield* Effect.fail(
          new Error("no public address: set hooks.url in the core's config"),
        )
      }
      if (input.user !== undefined) {
        const { user } = input
        yield* Effect.sync(() => {
          writeFileAtomic(EXPECT_FILE, JSON.stringify({ user }))
        })
      }
      return { link, signed_in_as: yield* npm.user }
    }),
)

const tapped = webhook((given) =>
  Effect.gen(function* opening() {
    // A HEAD (a link checked, not opened) opens no sign-in.
    if (given.method === "HEAD") {
      return { status: 200, body: "" }
    }
    const npm = yield* Npm
    const session = yield* npm.tapped
    const reply: Reply = {
      status: 302,
      headers: {
        location: session.loginUrl,
        "content-type": "text/html",
        "cache-control": "no-store",
      },
      body: page(session.loginUrl),
    }
    return reply
  }),
)

export const npmApp = defineApp({
  name: "npm",
  version: "0.1.0",
  tools: [signinLink, tapped],
  events: [SignedIn, SignIn, Heartbeat],
})
