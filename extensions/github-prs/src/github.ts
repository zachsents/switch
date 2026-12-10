// GitHub's REST API as any of the user's GitHub accounts, ETag-cached: an answer that hasn't changed
// (a 304) costs nothing against the rate limit, and says so (changed false). The accounts are the
// GitHub connections the user connects (a token each, from the core), and the machine's own login
// (GH_TOKEN, else gh's) as one more, local, unless a connection signs in as the same login.
import { Context, Effect, Option, Schema } from "effect"
import { Host } from "switch-ext-kit"
import type { HostService } from "switch-ext-kit"

/** An environment variable, when it's set to something: as Python's `os.environ.get(name) or …`. */
export const env = (name: string) => {
  const v = process.env[name]
  return v === undefined || v === "" ? undefined : v
}

export const API = env("GITHUB_PRS_API") ?? "https://api.github.com"

/** A string with something in it. */
const filled = (s: string | null | undefined): s is string =>
  s !== null && s !== undefined && s !== ""

/** GitHub has no such thing, or this login can't see it. */
export class LookupError extends Error {
  override readonly name = "LookupError"
}

export class RuntimeError extends Error {
  override readonly name = "RuntimeError"
}

export interface Stats {
  started_at: number
  polls: number
  requests: number
  not_modified: number
  observed: number
  last_poll_at: number | null
  last_change_at: number | null
  error: string | null
  /** Since when it has been failing without a clean pass between (ms), while it is. */
  failing_since: number | null
  last_failure: string | null
  last_failure_at: number | null
}

/** How it is: kept in its status and heartbeat. */
export const stats: Stats = {
  started_at: Date.now(),
  polls: 0,
  requests: 0,
  not_modified: 0,
  observed: 0,
  last_poll_at: null,
  last_change_at: null,
  error: null,
  failing_since: null,
  last_failure: null,
  last_failure_at: null,
}

/** The connection kind its accounts are: a GitHub token each, any number. */
export const PROVIDER = "github"
/** The account of the machine it runs on: GH_TOKEN (or GITHUB_TOKEN), else gh's login. */
export const LOCAL = "local"

/** Which account the calls under it are as; empty is the only one there is. */
export const Account = Context.Reference<string>("github-prs/Account", {
  defaultValue: () => "",
})

/** How one account stands, in its status and heartbeat. */
export interface Standing {
  login: string | null
  rate_remaining: number | null
  rate_reset: number | null
}

/** account -> how it stands. */
export const standings = new Map<string, Standing>()

const standingOf = (account: string) => {
  const got = standings.get(account)
  if (got) {
    return got
  }
  const made: Standing = { login: null, rate_remaining: null, rate_reset: null }
  standings.set(account, made)
  return made
}

const FETCH_MS = 20_000
const CACHED = 300
const DROPPED = 100
const LISTED_MS = 30_000

/** The world outside: one HTTP GET to GitHub, as its status, headers and body. */
const fetchOnce = (url: string, headers: Record<string, string>) =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(FETCH_MS) })
      return { status: res.status, headers: res.headers, raw: await res.text() }
    },
    catch: (e) => (e instanceof Error ? e : new RuntimeError(String(e))),
  })

/** GitHub's own hiccups: a gateway that gave up, or a server too busy for a moment. */
const GATEWAY = new Set([502, 503, 504])
/** How long a GET waits before each try again, after a hiccup: GitHub's, or the network's. */
const RETRY_MS = Number(env("GITHUB_PRS_RETRY_MS") ?? 1000)
export const RETRIES_MS = [RETRY_MS, RETRY_MS * 4]

/**
 * A read tried again, with backoff, while it fails on the way (a timeout, a dropped socket, a name
 * that didn't resolve) or GitHub's gateway answers for it: only the last try's failure is told.
 */
export const patiently = <A extends { readonly status: number }, E>(
  once: Effect.Effect<A, E>,
  waits: readonly number[] = RETRIES_MS,
) =>
  Effect.gen(function* trying() {
    for (const wait of waits) {
      const got = yield* Effect.result(once)
      if (got._tag === "Success" && !GATEWAY.has(got.success.status)) {
        return got.success
      }
      yield* Effect.sleep(wait)
    }
    return yield* once
  })

const tokenFromGh = Effect.promise(async () => {
  try {
    const p = Bun.spawn(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "ignore",
      timeout: FETCH_MS,
    })
    const out = await new Response(p.stdout).text()
    return (await p.exited) === 0 ? out.trim() : ""
  } catch {
    return ""
  }
})

/** account -> its token, as last given. */
const tokens = new Map<string, string>()
const cache = new Map<string, readonly [string, unknown]>()

let localAskedAt = 0

/** The machine's own token: "" when it has none. */
const localToken = (again: boolean) =>
  Effect.gen(function* tokening() {
    const had = tokens.get(LOCAL)
    // None last time: asked again a minute on, for a gh login made since.
    if (!again && had !== undefined && (had !== "" || localAskedAt > Date.now() - LISTED_MS * 2)) {
      return had
    }
    const given = env("GH_TOKEN") ?? env("GITHUB_TOKEN") ?? ""
    const gh = again || given === "" ? yield* tokenFromGh : ""
    const token = again ? gh || given : given || gh
    tokens.set(LOCAL, token)
    localAskedAt = Date.now()
    return token
  })

/** The token of an account: a connected one's from the host, the local one's from the machine. */
const tokenOf = (account: string, again: boolean) =>
  Effect.gen(function* tokening() {
    if (account === LOCAL) {
      const token = yield* localToken(again)
      if (token === "") {
        return yield* Effect.fail(
          new RuntimeError("no GitHub token on this machine (gh auth login, or set GH_TOKEN)"),
        )
      }
      return token
    }
    const had = tokens.get(account)
    if (!again && had !== undefined && had !== "") {
      return had
    }
    const host = yield* Host
    const token = yield* host.token(PROVIDER, account)
    if (token === "") {
      return yield* Effect.fail(new RuntimeError(`GitHub account ${account} has no token`))
    }
    tokens.set(account, token)
    return token
  })

let connected: { readonly names: readonly string[]; readonly at: number } | null = null

/** The connected GitHub accounts, asked of the host at most every half minute: none without one. */
const connectedAccounts = Effect.gen(function* listing() {
  if (connected !== null && connected.at > Date.now() - LISTED_MS) {
    return connected.names
  }
  const host = yield* Host
  // The host unreachable for a moment: the accounts it last named, so no repo changes hands.
  const names = yield* host
    .accounts(PROVIDER)
    .pipe(Effect.orElseSucceed((): readonly string[] => connected?.names ?? []))
  connected = { names: names.filter((n) => n !== ""), at: Date.now() }
  return connected.names
})

/** The GitHub login an account signs in as, once known; null while it can't be read. */
const loginOf = (account: string) =>
  Effect.gen(function* naming() {
    const had = standings.get(account)?.login
    if (filled(had)) {
      return had
    }
    const user = yield* Effect.option(Effect.provideService(getAs(User, "user"), Account, account))
    const login = Option.isSome(user) ? (user.value.parsed.login ?? null) : null
    standingOf(account).login = login
    return login
  })

/**
 * Every account it reads as: each connected one, and the machine's own (local) while it has a
 * token whose login no connected account has.
 */
export const accounts = Effect.gen(function* listing() {
  const names = [...(yield* connectedAccounts)]
  const logins = new Set<string>()
  for (const name of names) {
    const login = yield* loginOf(name)
    if (filled(login)) {
      logins.add(login.toLowerCase())
    }
  }
  if ((yield* localToken(false)) !== "") {
    const login = yield* loginOf(LOCAL)
    if (!filled(login) || !logins.has(login.toLowerCase())) {
      names.push(LOCAL)
    }
  }
  for (const name of standings.keys()) {
    if (!names.includes(name)) {
      standings.delete(name)
    }
  }
  return names
})

/**
 * The account a call is as: the one named (by its connection's name or its GitHub login), else
 * `usual` when it's still one, else the only one; an error naming them otherwise.
 */
export const choose = (named: string | undefined, usual?: string) =>
  Effect.gen(function* choosing() {
    const all = yield* accounts
    const listed = all
      .map((a) => {
        const login = standings.get(a)?.login
        return filled(login) && login !== a ? `${a} (${login})` : a
      })
      .join(", ")
    if (filled(named)) {
      const want = named.toLowerCase()
      const found =
        all.find((a) => a.toLowerCase() === want) ??
        all.find((a) => standings.get(a)?.login?.toLowerCase() === want)
      if (found === undefined) {
        return yield* Effect.fail(
          new LookupError(`no GitHub account ${named} (accounts: ${listed || "none"})`),
        )
      }
      return found
    }
    if (filled(usual) && all.includes(usual)) {
      return usual
    }
    const [only] = all
    if (only === undefined) {
      return yield* Effect.fail(
        new RuntimeError(
          "no GitHub account: connect one (connections_request github), or gh auth login on the machine it runs on",
        ),
      )
    }
    if (all.length > 1) {
      return yield* Effect.fail(
        new RuntimeError(`several GitHub accounts (${listed}): say which with account`),
      )
    }
    return only
  })

/** The account of the calls under it: Account's, else the only one. */
const current = Effect.gen(function* currently() {
  const named = yield* Account
  return named === "" ? yield* choose(undefined) : named
})

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const headersOf = (token: string) => ({
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "switchboard-github-prs",
})

const notSignedIn = (account: string) =>
  new RuntimeError(
    account === LOCAL
      ? "GitHub: not signed in (gh auth login on the machine it runs on, or set GH_TOKEN)"
      : `GitHub: account ${account}'s token is refused (connect it again)`,
  )

/** What GitHub answers, and whether it's new since the last time this was asked. */
export const get = (
  pathname: string,
  params: Readonly<Record<string, string | number>> = {},
): Effect.Effect<{ readonly parsed: unknown; readonly changed: boolean }, Error, HostService> =>
  Effect.gen(function* getting() {
    const account = yield* current
    let url = `${API}/${pathname.replace(/^\/+/u, "")}`
    const query = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) {
      query.append(k, String(v))
    }
    if (query.size > 0) {
      url += `?${query.toString()}`
    }
    const key = `${account} ${url}`
    for (const attempt of [1, 2]) {
      const headers: Record<string, string> = headersOf(yield* tokenOf(account, attempt === 2))
      const cached = cache.get(key)
      if (cached) {
        const [etag] = cached
        headers["If-None-Match"] = etag
      }
      const { status, headers: got, raw } = yield* patiently(fetchOnce(url, headers))
      stats.requests += 1
      const remaining = got.get("x-ratelimit-remaining")
      // Search has its own, smaller allowance (30 a minute): the standing is the core one.
      const resource = got.get("x-ratelimit-resource")
      if (remaining !== null && remaining !== "" && (resource === null || resource === "core")) {
        const s = standingOf(account)
        s.rate_remaining = Math.trunc(Number(remaining))
        s.rate_reset = Math.trunc(Number(got.get("x-ratelimit-reset") ?? "0")) * 1000 || null
      }
      if (status === 401 && attempt === 1) {
        continue
      }
      if (status === 304 && cached) {
        stats.not_modified += 1
        return { parsed: cached[1], changed: false }
      }
      if (status === 404) {
        return yield* Effect.fail(
          new LookupError(`GitHub has no ${pathname} (or ${account} can't see it)`),
        )
      }
      if (status >= 400) {
        return yield* Effect.fail(
          new RuntimeError(`GitHub GET ${pathname} answered ${status}: ${raw.slice(0, 200)}`),
        )
      }
      const parsed = raw === "" ? {} : yield* parseJson(raw)
      const etag = got.get("etag")
      if (etag !== null && etag !== "") {
        cache.set(key, [etag, parsed])
        if (cache.size > CACHED) {
          for (const k of [...cache.keys()].slice(0, DROPPED)) {
            cache.delete(k)
          }
        }
      }
      return { parsed, changed: true }
    }
    return yield* Effect.fail(notSignedIn(account))
  })

/** A change sent to GitHub (POST, PATCH, PUT, DELETE): its answer, never cached. */
export const send = (
  method: string,
  pathname: string,
  body?: unknown,
): Effect.Effect<unknown, Error, HostService> =>
  Effect.gen(function* sending() {
    const account = yield* current
    const url = `${API}/${pathname.replace(/^\/+/u, "")}`
    for (const attempt of [1, 2]) {
      const headers: Record<string, string> = {
        ...headersOf(yield* tokenOf(account, attempt === 2)),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      }
      const { status, raw } = yield* Effect.tryPromise({
        try: async () => {
          const res = await fetch(url, {
            method,
            headers,
            ...(body !== undefined && { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(FETCH_MS),
          })
          return { status: res.status, raw: await res.text() }
        },
        catch: (e) => (e instanceof Error ? e : new RuntimeError(String(e))),
      })
      stats.requests += 1
      if (status === 401 && attempt === 1) {
        continue
      }
      if (status === 404) {
        return yield* Effect.fail(
          new LookupError(`GitHub has no ${pathname} (or ${account} can't change it)`),
        )
      }
      if (status >= 400) {
        return yield* Effect.fail(
          new RuntimeError(`GitHub ${method} ${pathname} answered ${status}: ${raw.slice(0, 200)}`),
        )
      }
      return raw === "" ? {} : yield* parseJson(raw)
    }
    return yield* Effect.fail(notSignedIn(account))
  })

/** `get`, its answer decoded as `schema`. */
export const getAs = <A>(
  schema: Schema.Codec<A, unknown>,
  pathname: string,
  params: Readonly<Record<string, string | number>> = {},
): Effect.Effect<{ readonly parsed: A; readonly changed: boolean }, Error, HostService> =>
  Effect.flatMap(get(pathname, params), ({ parsed, changed }) =>
    Effect.map(Schema.decodeUnknownEffect(schema)(parsed), (p) => ({ parsed: p, changed })),
  )

// What it reads of GitHub's answers; whatever else they hold, it ignores.
const text = Schema.optionalKey(Schema.NullOr(Schema.String))
const int = Schema.optionalKey(Schema.NullOr(Schema.Int))
const side = Schema.Struct({
  ref: text,
  sha: text,
  repo: Schema.optionalKey(Schema.NullOr(Schema.Struct({ full_name: text }))),
})

export const Pull = Schema.Struct({
  number: Schema.Int,
  title: text,
  state: Schema.String,
  draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  user: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: text }))),
  head: Schema.optionalKey(Schema.NullOr(side)),
  base: Schema.optionalKey(Schema.NullOr(side)),
  html_url: text,
  created_at: text,
  updated_at: text,
  merged_at: text,
  closed_at: text,
  merge_commit_sha: text,
  body: text,
})
export type Pull = typeof Pull.Type

export const Pulls = Schema.Array(Pull)

export const Run = Schema.Struct({
  id: int,
  workflow_id: int,
  name: text,
  head_sha: text,
  status: text,
  conclusion: text,
  run_attempt: int,
  created_at: text,
  html_url: text,
})
export type Run = typeof Run.Type

export const Runs = Schema.Struct({ workflow_runs: Schema.optionalKey(Schema.Array(Run)) })
export type Runs = typeof Runs.Type

export const Found = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(Schema.Struct({ repository_url: text }))),
})
export const User = Schema.Struct({ login: text })
export const Comments = Schema.Array(Schema.Struct({ body: text }))
export const Compared = Schema.Struct({ status: text })

/** A repository's webhook, as GitHub lists it. */
export const Hook = Schema.Struct({
  id: Schema.Int,
  config: Schema.optionalKey(Schema.NullOr(Schema.Struct({ url: text }))),
})
export const Hooks = Schema.Array(Hook)
