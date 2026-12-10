// It finds the repos where any of the user's GitHub accounts authored a pull request in the last two
// weeks (and any repo a `pr` call names), each read as one of those accounts, and gives each a
// webhook to this extension's address: GitHub pushes each change (a pull request, a review, a check,
// a run), and only then is that repo's pull requests and Actions runs read, with ETags. A repo where
// its account can't add a hook (someone else's) is read on a clock instead, every 10 s while busy
// and every 2 min while quiet. What lasts between runs is in home/state.json, the hooks' secret in
// home/hook-secret.
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Cause, Effect, Option, Schema } from "effect"
import { isJson, writeFileAtomic } from "switch-ext-kit"
import type { HostService } from "switch-ext-kit"
import { hookUrl, signedBy } from "./hooks/hooks.ts"
import type { Post, Reply } from "./hooks/hooks.ts"

import {
  Account,
  accounts,
  env,
  Found,
  getAs,
  Hooks,
  LookupError,
  Pulls,
  Runs,
  send,
  standings,
  stats,
} from "./github.ts"
import type { Pull } from "./github.ts"
import {
  asked,
  consider,
  Emit,
  entityOf,
  entry,
  Facts,
  factsOf,
  failed,
  filled,
  followTrains,
  Heartbeat,
  known,
  Landed,
  landed,
  log,
  ms,
  NAME,
  now,
  repos,
  rollup,
  same,
} from "./prs.ts"

const seconds = (name: string, fallback: number) => Number(env(name) ?? fallback)

/** How often it says how it is, in vitals/github-prs. */
const HEARTBEAT_S = seconds("GITHUB_PRS_HEARTBEAT_S", 300)
/** Its first heartbeat waits this long, for its first look at GitHub, so it says how that went. */
const FIRST_BEAT_S = seconds("GITHUB_PRS_FIRST_BEAT_S", 15)
/** How often a busy repo is polled: one with a pull request changed in the last 2 hours, or checks running. */
export const BUSY_S = seconds("GITHUB_PRS_BUSY_S", 10)
/** How often a quiet repo is polled. */
export const QUIET_S = seconds("GITHUB_PRS_QUIET_S", 120)
export const BUSY_FOR_S = 2 * 3600
/** How often it looks again for the repos to watch. */
const DISCOVER_S = seconds("GITHUB_PRS_DISCOVER_S", 600)
/** A repo is watched while the user's account authored a pull request there within this many days. */
const WINDOW_DAYS = 14
/** What it remembers of a closed pull request goes once it's this old. */
const KEEP_DAYS = 30
/** Repos always watched, besides the ones it finds (owner/repo, comma-separated). */
const EXTRA = (env("GITHUB_PRS_REPOS") ?? "")
  .split(",")
  .map((r) => r.trim())
  .filter(Boolean)
const PAGE = 50
const MAX_PAGES = 6
const DAY_S = 86_400
const HOUR_S = 3600
const RETRY_S = 60
const RUNNING_FOR_S = 600
const ERROR_LENGTH = 300
const REPOS = "/repos/"

export const HOME = path.resolve("home")
const STATE = path.join(HOME, "state.json")
const SECRET = path.join(HOME, "hook-secret")
/** What a repo's hook sends: whatever changes a pull request, its reviews or its checks. */
const HOOK_EVENTS = [
  "pull_request",
  "pull_request_review",
  "check_suite",
  "check_run",
  "workflow_run",
  "status",
  "push",
]
/** The path every address of this extension's shares, whatever the core's public address. */
const OURS = "/in/github-prs/"

/** The secret GitHub signs each delivery with, made once. */
const secret = (() => {
  let kept: string | null = null
  return () => {
    if (kept === null) {
      kept = existsSync(SECRET) ? readFileSync(SECRET, "utf-8").trim() : ""
      if (kept === "") {
        kept = crypto.randomUUID().replaceAll("-", "")
        mkdirSync(HOME, { recursive: true, mode: 0o700 })
        writeFileAtomic(SECRET, kept, 0o600)
      }
    }
    return kept
  }
})()

/** Wakes the loop: a hook said a repo changed. */
let poke = () => {
  // Nothing waits yet.
}
const poked = Effect.callback<undefined>((resume) => {
  poke = () => {
    resume(Effect.undefined)
  }
})

export const discovered: { at: number; next: number; repos: readonly string[] } = {
  at: 0,
  next: 0,
  repos: [],
}

/**
 * Its pull requests newest-changed first: the first page, and more pages while every one on the page
 * changed since it last looked (a merge train merging dozens at once). null when nothing changed.
 */
const pullsSince = (repo: string, priorMax: string | null) =>
  Effect.gen(function* paging() {
    const asking = { state: "all", sort: "updated", direction: "desc", per_page: PAGE }
    const first = yield* getAs(Pulls, `repos/${repo}/pulls`, asking)
    if (!first.changed) {
      return null
    }
    let page = first.parsed
    const got: Pull[] = [...page]
    if (!filled(priorMax)) {
      return got
    }
    let n = 1
    while (page.length === PAGE && (page.at(-1)?.updated_at ?? "") > priorMax && n < MAX_PAGES) {
      n += 1
      page = (yield* getAs(Pulls, `repos/${repo}/pulls`, { ...asking, page: n })).parsed
      got.push(...page)
    }
    return got
  })

/**
 * Its latest Actions runs (params narrow them), and whether they changed: null for a repo without
 * Actions, which it then asks again only hourly.
 */
export const runsOf = (repo: string, params: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* running() {
    if ((repos.get(repo)?.no_actions_until ?? 0) > now()) {
      return { runs: null, changed: false }
    }
    return yield* getAs(Runs, `repos/${repo}/actions/runs`, { per_page: PAGE, ...params }).pipe(
      Effect.map(({ parsed, changed }) => ({ runs: parsed, changed })),
      Effect.catchIf(
        (e) => e instanceof LookupError,
        () =>
          Effect.sync(() => {
            entry(repo).no_actions_until = now() + HOUR_S
            return { runs: null, changed: false }
          }),
      ),
    )
  })

/** One look at a repo: its pull requests and Actions runs, recording what changed. How many records. */
const poll = (repo: string) =>
  Effect.gen(function* polling() {
    const r = entry(repo)
    let out = 0
    const pulls = yield* pullsSince(repo, r.max_updated)
    const { runs, changed: runsChanged } = yield* runsOf(repo)
    const t = now()
    const fresh = new Map<string, Facts>()
    if (pulls !== null) {
      for (const p of pulls) {
        const e = entityOf(repo, p.number)
        const prior = known.get(e)
        if (!prior && p.state !== "open" && (ms(p.updated_at) ?? 0) < (t - DAY_S) * 1000) {
          // Long settled before it watched: nothing to wake anyone for.
          continue
        }
        fresh.set(e, factsOf(repo, p, prior))
      }
      let top = ""
      for (const p of pulls) {
        if ((p.updated_at ?? "") > top) {
          top = p.updated_at ?? ""
        }
      }
      if (top !== "" && (!filled(r.max_updated) || top > r.max_updated)) {
        r.max_updated = top
      }
    }
    // Checks: the runs on each open pull request's head commit.
    const all = runs?.workflow_runs ?? []
    const bySha = Map.groupBy(all, (run) => run.head_sha ?? null)
    const running = all.some((run) => run.status !== "completed")
    if (runsChanged || fresh.size > 0) {
      const candidates = new Map(
        [...known].filter(([, f]) => f.repo === repo && f.state === "open"),
      )
      for (const [e, f] of fresh) {
        if (f.state === "open") {
          candidates.set(e, f)
        }
      }
      for (const [e, f] of candidates) {
        const { verdict, rows } = rollup(bySha.get(f.head_sha) ?? [])
        if (verdict !== null && (verdict !== f.checks || !same(rows, f.checks_runs))) {
          fresh.set(e, { ...(fresh.get(e) ?? f), checks: verdict, checks_runs: rows })
        }
      }
    }
    for (const f of (yield* followTrains(repo, fresh)).values()) {
      if (yield* consider(f)) {
        out += 1
      }
    }
    const busy = [...known.values()].some(
      (f) => f.repo === repo && (f.updated_at ?? 0) > (t - BUSY_FOR_S) * 1000,
    )
    if (busy || running) {
      r.busy_until = t + (busy ? BUSY_FOR_S : RUNNING_FOR_S)
    }
    r.polled_at = Math.trunc(t * 1000)
    r.watched_since ??= Math.trunc(t * 1000)
    r.error = null
    // A hooked repo is read again when GitHub says it changed; only one without is read on a clock.
    r.next =
      typeof r.hook === "number"
        ? Number.POSITIVE_INFINITY
        : t + (t < r.busy_until ? BUSY_S : QUIET_S)
    stats.polls += 1
    stats.last_poll_at = Math.trunc(t * 1000)
    return out
  })

/** The repos where an account authored a pull request lately, as owner/name. */
const authored = (account: string, since: string) =>
  Effect.gen(function* searching() {
    const { parsed: found } = yield* getAs(Found, "search/issues", {
      q: `is:pr author:@me updated:>=${since}`,
      per_page: 100,
      sort: "updated",
    })
    return (found.items ?? []).flatMap((i) => {
      const url = i.repository_url ?? ""
      const at = url.indexOf(REPOS)
      return at === -1 ? [] : [url.slice(at + REPOS.length)]
    })
  }).pipe(Effect.provideService(Account, account))

/**
 * The repos to watch, each read as one account: where any account authored a pull request lately
 * (as the one already reading it if that one found it too, else the first that did), the extra
 * ones, and the ones a pr call named. A repo of an account it couldn't search stays as it was.
 */
const discover = Effect.gen(function* discovering() {
  const t = now()
  if (t < discovered.next) {
    return true
  }
  // A failed look tries again in a minute.
  discovered.next = t + RETRY_S
  const since = Temporal.Instant.fromEpochMilliseconds(Math.trunc((t - WINDOW_DAYS * DAY_S) * 1000))
    .toString()
    .slice(0, "YYYY-MM-DD".length)
  const all = yield* accounts
  const [first] = all
  if (first === undefined) {
    return yield* Effect.fail(
      new LookupError(
        "no GitHub account: connect one (connections_request github), or gh auth login on the machine it runs on",
      ),
    )
  }
  /** repo -> the accounts that found it, in order. */
  const finders = new Map<string, string[]>()
  const unsearched = new Set<string>()
  for (const account of all) {
    const got = yield* Effect.result(authored(account, since))
    if (got._tag === "Failure") {
      unsearched.add(account)
      failed(`finding repos as ${account}`, got.failure)
      continue
    }
    for (const repo of got.success) {
      finders.set(repo, [...(finders.get(repo) ?? []), account])
    }
  }
  for (const [repo, until] of asked) {
    if (until < t) {
      asked.delete(repo)
    }
  }
  const owner = (repo: string) => {
    const was = repos.get(repo)?.account
    const by = finders.get(repo) ?? []
    if (filled(was) && (by.includes(was) || (by.length === 0 && all.includes(was)))) {
      return was
    }
    return by[0] ?? first
  }
  const names = new Map<string, string>()
  for (const repo of [...finders.keys(), ...EXTRA, ...asked.keys()]) {
    names.set(repo, owner(repo))
  }
  for (const [repo, r] of repos) {
    if (!names.has(repo) && filled(r.account) && unsearched.has(r.account)) {
      names.set(repo, r.account)
    }
  }
  for (const [repo, r] of repos) {
    if (!names.has(repo)) {
      if (typeof r.hook === "number" && filled(r.account) && all.includes(r.account)) {
        yield* Effect.ignore(
          Effect.provideService(
            send("DELETE", `repos/${repo}/hooks/${r.hook}`),
            Account,
            r.account,
          ),
        )
      }
      repos.delete(repo)
    }
  }
  for (const [repo, account] of names) {
    const r = entry(repo)
    if (r.account !== account) {
      // Read as another account now: its hook is that one's to make, if it can.
      r.account = account
      delete r.hook
    }
    yield* Effect.provideService(hooked(repo), Account, account)
  }
  discovered.at = t
  // An account it couldn't search is searched again in a minute, not left failing for ten.
  discovered.next = t + (unsearched.size === 0 ? DISCOVER_S : RETRY_S)
  discovered.repos = [...names.keys()].toSorted()
  return unsearched.size === 0
})

/**
 * A repo given its webhook to this extension's address, once per address: GitHub's own if it has
 * one already, an old address's moved to this one. A repo the login can't add one to is left
 * without (hook null), read on a clock.
 */
const hooked = (repo: string) =>
  Effect.gen(function* hooking() {
    const r = entry(repo)
    const address = hookUrl()
    if (address === null || (r.hook !== undefined && r.hook_address === address)) {
      return
    }
    const config = { url: address, content_type: "json", secret: secret(), insecure_ssl: "0" }
    const made = yield* Effect.result(
      Effect.gen(function* making() {
        const { parsed } = yield* getAs(Hooks, `repos/${repo}/hooks`)
        const had = parsed.find((h) => (h.config?.url ?? "").includes(OURS))
        if (had === undefined) {
          const created = yield* send("POST", `repos/${repo}/hooks`, {
            name: "web",
            active: true,
            events: HOOK_EVENTS,
            config,
          })
          const id = isJson(created) ? created.id : null
          return typeof id === "number" ? id : null
        }
        yield* send("PATCH", `repos/${repo}/hooks/${had.id}`, {
          active: true,
          events: HOOK_EVENTS,
          config,
        })
        return had.id
      }),
    )
    r.hook = made._tag === "Success" ? made.success : null
    r.hook_address = address
    if (made._tag === "Failure" && !(made.failure instanceof LookupError)) {
      // Not a repo it can't hook (GitHub's 404 to a login without admin there): tried again next look.
      delete r.hook
      failed(`hooking ${repo}`, made.failure)
    }
    // Read now: what changed before the hook was there.
    r.next = Math.min(r.next, now())
  })

/** A delivery from a repo's hook: signed with its secret, it makes that repo due now. */
export const pushed = (post: Post) =>
  Effect.sync((): Reply | null => {
    const signature = post.headers["x-hub-signature-256"] ?? ""
    if (!signedBy(secret(), post.body, signature, "sha256=")) {
      return { status: 401, body: "Bad signature" }
    }
    let body: unknown = null
    try {
      body = JSON.parse(post.body)
    } catch {
      return { status: 400, body: "Not JSON" }
    }
    const repository = isJson(body) ? body.repository : null
    const name = isJson(repository) ? repository.full_name : null
    const r = typeof name === "string" ? repos.get(name) : undefined
    if (r !== undefined) {
      r.next = 0
      poke()
    }
    return null
  })

const due = () => {
  const t = now()
  return [...repos]
    .filter(([, r]) => r.next <= t)
    .toSorted(([a, x], [b, y]) => x.next - y.next || (a < b ? -1 : 1))
    .map(([name]) => name)
}

/** Whatever went wrong, as the error Python caught. */
const squashed = (cause: Cause.Cause<unknown>) => Cause.squash(cause)

/** One pass of the loop: find the repos (now and then), poll the ones that are due. */
const tick = Effect.gen(function* ticking() {
  let ok = yield* discover.pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        failed("finding repos", squashed(cause))
        return false
      }),
    ),
  )
  for (const repo of due()) {
    const polled = yield* poll(repo).pipe(
      Effect.provideService(Account, repos.get(repo)?.account ?? ""),
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const e = squashed(cause)
          failed(repo, e)
          const r = repos.get(repo)
          if (r) {
            r.error = (e instanceof Error ? e.message : String(e)).slice(0, ERROR_LENGTH)
            r.next = now() + QUIET_S
          }
          return false
        }),
      ),
    )
    ok &&= polled
  }
  if (ok) {
    // A clean pass: what failed before has come right (last_failure keeps it).
    stats.error = null
    stats.failing_since = null
  }
  save()
})

let saved: string | null = null

export const save = () => {
  const t = now()
  const old = (t - KEEP_DAYS * DAY_S) * 1000
  for (const [e, f] of known) {
    if (f.state !== "open" && (f.updated_at ?? 0) < old) {
      known.delete(e)
    }
  }
  for (const [e, got] of landed) {
    if (got.noted < old) {
      landed.delete(e)
    }
  }
  const body = JSON.stringify({
    asked: Object.fromEntries(asked),
    known: Object.fromEntries(known),
    landed: Object.fromEntries(landed),
    repos: Object.fromEntries(
      [...repos].map(([k, v]) => [
        k,
        {
          max_updated: v.max_updated,
          watched_since: v.watched_since,
          ...(v.account !== undefined && { account: v.account }),
          ...(v.hook !== undefined && { hook: v.hook, hook_address: v.hook_address }),
        },
      ]),
    ),
  })
  if (body === saved) {
    return
  }
  mkdirSync(HOME, { recursive: true, mode: 0o700 })
  writeFileAtomic(STATE, body)
  saved = body
}

const Saved = Schema.Struct({
  known: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  asked: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Finite))),
  landed: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
  repos: Schema.optionalKey(
    Schema.NullOr(
      Schema.Record(
        Schema.String,
        Schema.Struct({
          max_updated: Schema.optionalKey(Schema.NullOr(Schema.String)),
          watched_since: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
          hook: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
          hook_address: Schema.optionalKey(Schema.String),
          account: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  ),
})
const readSaved = Schema.decodeUnknownOption(Schema.fromJsonString(Saved))
const factsFrom = Schema.decodeUnknownOption(Facts)
const landedFrom = Schema.decodeUnknownOption(Landed)

const load = () => {
  const got = existsSync(STATE) ? readSaved(readFileSync(STATE, "utf-8")) : Option.none()
  if (Option.isNone(got)) {
    return
  }
  const s = got.value
  for (const [e, raw] of Object.entries(s.known ?? {})) {
    const f = factsFrom(raw)
    if (Option.isSome(f)) {
      known.set(e, f.value)
    }
  }
  for (const [repo, until] of Object.entries(s.asked ?? {})) {
    asked.set(repo, until)
  }
  for (const [e, raw] of Object.entries(s.landed ?? {})) {
    const l = landedFrom(raw)
    if (Option.isSome(l)) {
      landed.set(e, l.value)
    }
  }
  for (const [repo, kept] of Object.entries(s.repos ?? {})) {
    const r = entry(repo)
    r.max_updated = kept.max_updated ?? null
    r.watched_since = kept.watched_since ?? null
    if (kept.account !== undefined) {
      r.account = kept.account
    }
    if (kept.hook !== undefined && kept.hook_address !== undefined) {
      r.hook = kept.hook
      r.hook_address = kept.hook_address
    }
  }
}

/**
 * Failing only once a failure has outlasted the tries again after it (a minute for the search, two
 * for a repo's read): a hiccup the next pass clears isn't news.
 */
export const PERSIST_S = seconds("GITHUB_PRS_PERSIST_S", QUIET_S + RETRY_S)

/** What its heartbeat says: failing while a failure has persisted, else what it watches. */
export const summaryOf = (
  s: Pick<typeof stats, "error" | "failing_since">,
  said: string,
  at = Date.now(),
) =>
  filled(s.error) && s.failing_since !== null && at - s.failing_since >= PERSIST_S * 1000
    ? `Failing: ${s.error}`
    : said

/** Says how it is, in vitals/github-prs. */
const heartbeat = Effect.gen(function* beating() {
  const t = now()
  const n = repos.size
  const busy = [...repos.values()].filter((r) => t < r.busy_until).length
  const facts = {
    ...stats,
    accounts: Object.fromEntries(standings),
    repos: n,
    busy_repos: busy,
    known: known.size,
  }
  const said = `Watching ${n} repos as ${standings.size} accounts (${busy} busy), ${known.size} pull requests known`
  const emit = yield* Emit
  yield* emit(
    Heartbeat.record({
      entity: `sense:${NAME}`,
      summary: summaryOf(stats, said),
      facts,
    }),
  )
})

/** A sense that dies takes the server with it, so its host starts it again. */
const guarded = (name: string, loop: Effect.Effect<never, unknown, Emit | HostService>) =>
  loop.pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        log(`${name} stopped:\n${Cause.pretty(cause)}`)
        process.exit(1)
      }),
    ),
  )

/** How long until something is due: a repo without a hook, or the next look for repos. */
const untilDue = () => {
  let { next } = discovered
  for (const r of repos.values()) {
    next = Math.min(next, r.next)
  }
  return Math.max(1, next - now()) * 1000
}

export const watch = guarded(
  "watch",
  Effect.andThen(
    Effect.sync(load),
    // gap-filler: GitHub pushes nothing when the user opens a pull request in a repo not watched
    // yet, nor for a repo the login can't add a hook to; the look for repos (every 10 min) and
    // those repos alone are read on a clock. A hooked repo waits for GitHub's push (poke).
    Effect.forever(
      Effect.andThen(
        tick,
        Effect.suspend(() => Effect.raceFirst(Effect.sleep(untilDue()), poked)),
      ),
    ),
  ),
)

export const beat = guarded(
  "beat",
  Effect.andThen(
    Effect.sleep(FIRST_BEAT_S * 1000),
    // periodic: the heartbeat its manifest promises.
    Effect.forever(Effect.andThen(heartbeat, Effect.sleep(HEARTBEAT_S * 1000))),
  ),
)
