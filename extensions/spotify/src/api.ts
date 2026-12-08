// The Spotify Web API as the user's connected accounts, any number of them. The accounts and their
// access tokens come from Switch's connections through the host (`connections/list`,
// `connections/token`); this keeps none. Which account a call is for is `CurrentAccount`: the one
// given, else the only one connected.
import { Context, Deferred, Effect, Layer, Queue } from "effect"
import { Peer } from "switch-ext-kit"
import type { PeerService, Send } from "switch-ext-kit"

import { SpotifyError } from "./error.ts"
import { list, rec, str } from "./shape.ts"

const API = "https://api.spotify.com/v1"
const PROVIDER = "spotify"

export type Query = Readonly<Record<string, string | number | boolean | undefined>>

/** The account (as the connection names it) the calls under it are for; empty is the default. */
export const CurrentAccount = Context.Reference<string>("spotify/CurrentAccount", {
  defaultValue: () => "",
})

export interface SpotifyShape {
  /** One Web API call: its JSON, or null when Spotify sends nothing back (204, an empty body). */
  readonly call: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    options?: { readonly query?: Query; readonly body?: unknown },
  ) => Effect.Effect<unknown, SpotifyError>
  /** The connected accounts, as the connection names them. */
  readonly accounts: Effect.Effect<readonly string[], SpotifyError>
  /** Waits until a call changes the account's player (play, pause, skip, seek, a device). */
  readonly changed: (account: string) => Effect.Effect<void>
}

export class Spotify extends Context.Service<Spotify, SpotifyShape>()("spotify/Spotify") {}

/** Spotify's error body: `{ error: { status, message, reason? } }` from the API, `{ error, error_description }` from accounts. */
const errorOf = (status: number, body: unknown) => {
  const e = rec(body).error
  const inner = rec(e)
  const message =
    str(inner.message) || str(rec(body).error_description) || str(e) || `Spotify said ${status}`
  return str(inner.reason) === "" ? message : `${message} (${str(inner.reason)})`
}

const parse = (text: string): unknown => {
  if (text.trim() === "") {
    return null
  }
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const unreached = (e: unknown) =>
  e instanceof SpotifyError
    ? e
    : new SpotifyError({ status: 0, message: e instanceof Error ? e.message : String(e) })

const notConnected = () => new SpotifyError({ status: 401, message: "Spotify isn't connected" })

const make = Effect.gen(function* making() {
  const ready = yield* Deferred.make<Send | null>()
  const changes = new Map<string, Queue.Queue<true>>()
  const held = new Map<string, { readonly token: string; readonly expires: number }>()
  let known: { readonly accounts: readonly string[]; readonly at: number } | null = null

  const queueOf = (account: string) =>
    Effect.gen(function* queueing() {
      const had = changes.get(account)
      if (had !== undefined) {
        return had
      }
      const made = yield* Queue.sliding<true>(1)
      changes.set(account, made)
      return made
    })

  const ask = (method: string, params: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* asking() {
      const send = yield* Deferred.await(ready)
      if (send === null) {
        return yield* Effect.fail(new SpotifyError({ status: 0, message: "No host" }))
      }
      return rec(
        yield* Effect.tryPromise({ try: async () => await send(method, params), catch: unreached }),
      )
    })

  /** The connected accounts, asked of the host at most every half minute. */
  const accounts = Effect.gen(function* listing() {
    if (known !== null && known.at > Date.now() - 30_000) {
      return known.accounts
    }
    const listed = yield* ask("connections/list", { provider: PROVIDER })
    const found = list(listed.accounts)
      .map((a) => str(rec(a).account))
      .filter((a) => a !== "")
    known = { accounts: found, at: Date.now() }
    return found
  })

  /** The account a call is for: the one given, else the only one connected. */
  const resolve = Effect.gen(function* resolving() {
    const given = (yield* CurrentAccount) || undefined
    const all = yield* accounts
    if (given !== undefined && all.includes(given)) {
      return given
    }
    if (all.length === 0) {
      return yield* Effect.fail(notConnected())
    }
    if (given !== undefined) {
      return yield* Effect.fail(
        new SpotifyError({
          status: 404,
          message: `No Spotify account ${given} is connected (connected: ${all.join(", ")})`,
        }),
      )
    }
    const [only] = all
    if (all.length === 1 && only !== undefined) {
      return only
    }
    return yield* Effect.fail(
      new SpotifyError({
        status: 400,
        message: `Several Spotify accounts are connected (${all.join(", ")}): say which with account`,
      }),
    )
  })

  /** A fresh access token for the account, kept until a minute before it expires. */
  const token = (account: string) =>
    Effect.gen(function* tokening() {
      const had = held.get(account)
      if (had !== undefined && had.expires > Date.now() + 60_000) {
        return had.token
      }
      const t = yield* ask("connections/token", { provider: PROVIDER, account })
      if (str(t.token) === "") {
        return yield* Effect.fail(notConnected())
      }
      held.set(account, {
        token: str(t.token),
        expires: typeof t.expires === "number" ? t.expires : 0,
      })
      return str(t.token)
    })

  const request = (
    account: string,
    ...[method, path, options = {}]: Parameters<SpotifyShape["call"]>
  ): ReturnType<SpotifyShape["call"]> =>
    token(account).pipe(
      Effect.flatMap((bearer) =>
        Effect.tryPromise({
          try: async () => {
            const url = new URL(`${API}${path}`)
            for (const [k, v] of Object.entries(options.query ?? {})) {
              if (v !== undefined) {
                url.searchParams.set(k, String(v))
              }
            }
            const res = await fetch(url, {
              method,
              headers: {
                Authorization: `Bearer ${bearer}`,
                ...(options.body !== undefined && { "Content-Type": "application/json" }),
              },
              ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
            })
            const body = parse(await res.text())
            if (!res.ok) {
              if (res.status === 401) {
                held.delete(account)
              }
              const wait = Number(res.headers.get("retry-after"))
              throw new SpotifyError({
                status: res.status,
                message: errorOf(res.status, body),
                ...(wait > 0 && { retryAfter: wait }),
              })
            }
            return body
          },
          catch: unreached,
        }),
      ),
    )

  const call: SpotifyShape["call"] = (method, path, options) =>
    Effect.gen(function* calling() {
      const account = yield* resolve
      const body = yield* request(account, method, path, options)
      if (method !== "GET" && path.startsWith("/me/player")) {
        yield* Queue.offer(yield* queueOf(account), true)
      }
      return body
    })

  const peer = {
    attach: (send: Send | null) => {
      Deferred.doneUnsafe(ready, Effect.succeed(send))
    },
  }
  return {
    spotify: {
      call,
      accounts,
      changed: (account: string) =>
        Effect.flatMap(queueOf(account), (q) => Effect.asVoid(Queue.take(q))),
    },
    peer,
  }
})

/** Spotify, and the `Peer` that `serve` hands the host's connection to. */
export const spotifyLayer: Layer.Layer<Spotify | PeerService> = Layer.effectContext(
  make.pipe(
    Effect.map(({ spotify, peer }) => Context.make(Spotify, spotify).pipe(Context.add(Peer, peer))),
  ),
)
