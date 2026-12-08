// github-prs: pull requests in the active repos of the user's GitHub accounts (any number), as
// entities, so work can wake when one merges. Each pull request is the entity
// `pr:<owner>/<repo>#<number>` (lowercase), and it records an observation in github/prs only when
// something that matters changes: opened, pushed, retitled, draft or ready, merged, closed,
// reopened, or its checks (the latest Actions run of each workflow on its
// head commit) start, pass, fail or are cancelled. Merge trains (scripts/train.sh) are followed: which
// open train carries each pull request now, what replaced a closed train, and every pull request a
// train landed shows merged, whatever GitHub shows for it.
import { Effect, Schema } from "effect"
import { defineApp, tool } from "switch-ext-kit"
import type { HostService } from "switch-ext-kit"
import { webhook } from "./hooks/hooks.ts"

import {
  Account,
  accounts,
  choose,
  env,
  getAs,
  LOCAL,
  PROVIDER,
  Pull,
  send,
  standings,
  stats,
} from "./github.ts"
import {
  asked,
  consider,
  entityOf,
  entry,
  factsOf,
  filled,
  followTrains,
  given,
  Heartbeat,
  known,
  NAME,
  now,
  Pr,
  repos,
  rollup,
} from "./prs.ts"
import type { Emit, Facts } from "./prs.ts"
import { BUSY_FOR_S, BUSY_S, discovered, pushed, QUIET_S, runsOf, save } from "./sense.ts"

const DEFAULT_REPO = env("GITHUB_PRS_DEFAULT_REPO") ?? ""
/** A repo a `pr` call named is watched this long after, whoever's pull requests it has. */
const ASKED_FOR_S = 3 * 86_400
const LIMIT = 30
const MOST = 200

const INSTRUCTIONS = `Pull requests as entities work wakes on, sensed within ~10 s: pr:<owner>/<repo>#<number> (lowercase, like pr:owner/repo#371), facts.state open|merged|closed, facts.checks running|passed|failed|cancelled. To act the moment one merges or closes, the brain tool's expect with when \`entities | where id == "pr:owner/repo#371" and facts.state != "open"\`; for its CI, \`... and facts.head_sha == "<sha>" and facts.checks in ("passed", "failed", "cancelled")\` (failed as soon as one workflow fails). pr(number, repo) reads one fresh and answers with those queries filled in; prs lists what's sensed; status says how the sense is; comment, review (approve, request changes) and merge act on one as the user.

Accounts: every GitHub account the user connected (connections_request github: a token each, any number), and the machine's own gh login or GH_TOKEN as account "local" unless a connection is the same login. accounts lists them. Every tool takes an optional account (a connection's name or its GitHub login): pr, prs and status default to the account a repo is read as, or the only one; comment, review and merge need it when there are several.

Merge trains (scripts/train.sh: a train/ branch merging several pull requests onto main, landed by main fast-forwarding to it) are followed through every train that replaces another. An open pull request a train carries at its newest commit has facts.train, that train's number. Once a train lands, each one it carried at its newest commit is merged, with facts.landed_by naming the train, whatever GitHub shows for it (a rider closed by hand, or not marked yet); so is any pull request closed unmerged whose newest commit main already holds. So to act once a pull request is on main, wait on its own merged query, whichever train ends up landing it, never on a train, which may be replaced. A train itself has facts.carries (the numbers it carries, in order) and carried_heads (each one's commit, short), and once it closes unmerged, facts.replaced_by (the train that took its place).

Each observation (in github/prs) carries repo, number, ref (repo#371), title, state, draft, author, head_ref, head_sha, base_ref, url, created_at, updated_at, merged_at, closed_at, merge_commit, checks with checks_runs (the latest Actions run of each workflow on its head commit), train, landed_by, carries, carried_heads, replaced_by, and changed (seen, opened, pushed, retitled, draft, ready, merged, closed, reopened, checks …, on train #N, off its train, replaced by #N). It's recorded only when one of those changes, never twice for the same state.

It watches every repo where any of the accounts authored a pull request in the last two weeks (looked for every 10 min), and any repo a pr call names for three days after, polling each with ETags (free when nothing changed): every 10 s while it's busy, every 2 min while it's quiet.`

const waitsFor = (e: string, f: Facts) => ({
  done: `entities | where id == "${e}" and facts.state != "open"`,
  merged: `entities | where id == "${e}" and facts.state == "merged"`,
  ...(f.state === "open" &&
    filled(f.head_sha) && {
      checks: `entities | where id == "${e}" and facts.head_sha == "${f.head_sha}" and facts.checks in ("passed", "failed", "cancelled")`,
    }),
})

const account = Schema.optionalKey(Schema.String)
const ACCOUNT_NOTE =
  " account: which GitHub account (see accounts), needed only when several are and it isn't clear."

/** owner/name, from what a call gave (or the default). */
const repoOf = (named: string | undefined) =>
  Effect.gen(function* naming() {
    const repo = (named ?? DEFAULT_REPO).trim().replaceAll(/^\/+|\/+$/gu, "")
    if (repo.split("/").length !== 2) {
      return yield* Effect.fail(new Error(`repo is owner/name, like owner/repo, not '${repo}'`))
    }
    return repo
  })

/** The repos an account reads: all of them without one. */
const readAs = (named: string | undefined) =>
  Effect.gen(function* reading() {
    if (!filled(named)) {
      return null
    }
    const chosen = yield* choose(named)
    return new Set([...repos].filter(([, r]) => r.account === chosen).map(([name]) => name))
  })

/** One pull request read fresh as an account, recorded if it changed, with its wait queries. */
const fresh = (repo: string, number: number, as: string) =>
  Effect.gen(function* reading() {
    const e = entityOf(repo, number)
    const { parsed: p } = yield* getAs(Pull, `repos/${repo}/pulls/${number}`)
    const full = p.base?.repo?.full_name ?? repo
    const prior = known.get(e)
    asked.set(full, now() + ASKED_FOR_S)
    const r = entry(full)
    r.account ??= as
    r.busy_until = Math.max(r.busy_until, now() + BUSY_FOR_S)
    r.next = Math.min(r.next, now() + BUSY_S)
    let f = factsOf(full, p, prior)
    if (f.state === "open" && filled(f.head_sha)) {
      const { runs } = yield* runsOf(full, { head_sha: f.head_sha })
      const { verdict, rows } = rollup(runs?.workflow_runs ?? [])
      if (verdict !== null) {
        f = { ...f, checks: verdict, checks_runs: rows }
      }
    }
    const more = yield* followTrains(full, new Map([[e, f]]))
    f = more.get(e) ?? f
    more.delete(e)
    const recorded = yield* consider(f)
    for (const g of more.values()) {
      yield* consider(g)
    }
    save()
    return { entity: e, ...f, account: as, recorded: recorded !== null, when: waitsFor(e, f) }
  })

const pr = tool(
  "pr",
  {
    description: `One pull request as GitHub has it now (asked fresh, and recorded if it changed), with its entity and the \`when\` queries that wake work once it's merged or closed (done), merged, or its checks on this head finish (checks). repo is owner/name (default owner/repo); naming one watches it for three days whoever's pull requests it has, read as the account that asked.${ACCOUNT_NOTE}`,
    readOnly: true,
    input: Schema.Struct({ number: Schema.Int, repo: Schema.optionalKey(Schema.String), account }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const repo = yield* repoOf(input.repo)
      const as = yield* choose(input.account, repos.get(repo)?.account)
      return yield* Effect.provideService(fresh(repo, input.number, as), Account, as)
    }),
)

const prs = tool(
  "prs",
  {
    description:
      "The pull requests it has sensed, the most recently changed first: repo (owner/name), state (open, merged, closed) and account (the repos read as that one) narrow them.",
    readOnly: true,
    input: Schema.Struct({
      repo: Schema.optionalKey(Schema.String),
      state: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Int),
      account,
    }),
  },
  (input) =>
    Effect.gen(function* listing() {
      const theirs = yield* readAs(input.account)
      const rows = [...known]
        .filter(
          ([, f]) =>
            (theirs === null || theirs.has(f.repo)) &&
            (!filled(input.repo) || f.repo.toLowerCase() === input.repo.toLowerCase()) &&
            (!filled(input.state) || f.state === input.state),
        )
        .map(([e, f]) => ({
          entity: e,
          ref: f.ref,
          title: f.title,
          state: f.state,
          account: repos.get(f.repo)?.account ?? null,
          draft: f.draft,
          checks: f.checks,
          head_sha: f.head_sha,
          train: f.train,
          landed_by: f.landed_by,
          replaced_by: f.replaced_by,
          updated_at: f.updated_at,
          merged_at: f.merged_at,
          url: f.url,
        }))
        .toSorted((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0))
      return {
        count: rows.length,
        prs: rows.slice(0, Math.max(1, Math.min(given(input.limit) ? input.limit : LIMIT, MOST))),
      }
    }),
)

const status = tool(
  "status",
  {
    description:
      "How the sense is: each account (its login and rate limit left), the repos it watches (each read as which account, polled when, how often, its last error), its requests to GitHub and how many came back unchanged and free, and its last error. account narrows it to one account's.",
    readOnly: true,
    input: Schema.Struct({ account }),
  },
  (input) =>
    Effect.gen(function* telling() {
      const theirs = yield* readAs(input.account)
      const t = now()
      const watched = [...repos]
        .filter(([name]) => theirs === null || theirs.has(name))
        .toSorted(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, r]) => ({
          repo: name,
          account: r.account ?? null,
          polled_at: r.polled_at,
          every_s: t < r.busy_until ? BUSY_S : QUIET_S,
          open: [...known.values()].filter((f) => f.repo === name && f.state === "open").length,
          error: r.error,
          asked: asked.has(name),
        }))
      return {
        ...stats,
        accounts: Object.fromEntries(standings),
        repos: watched,
        known: known.size,
        discovered_at: Math.trunc(discovered.at * 1000) || null,
      }
    }),
)

const listAccounts = tool(
  "accounts",
  {
    description:
      "The GitHub accounts it reads and acts as, each with its GitHub login, its rate limit left and how many repos it's watching for: every connected GitHub account (connections_request github, a token each), and local, the machine's gh login or GH_TOKEN, unless a connection is the same login.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const all = yield* accounts
      return {
        accounts: all.map((a) => ({
          account: a,
          local: a === LOCAL,
          ...standings.get(a),
          repos: [...repos.values()].filter((r) => r.account === a).length,
        })),
      }
    }),
)

const Made = Schema.Struct({
  id: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  html_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Merged = Schema.Struct({
  merged: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
  message: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/**
 * A change to a pull request, sent as the account named (else the only one), and its repo read again
 * soon after: what it sends goes out in the user's name, so with several accounts it's never guessed.
 */
const acting = <A>(
  on: { readonly repo?: string; readonly account?: string },
  act: (repo: string) => Effect.Effect<A, Error, HostService>,
) =>
  Effect.gen(function* actingAs() {
    const repo = yield* repoOf(on.repo)
    const as = yield* choose(on.account)
    const out = yield* Effect.provideService(act(repo), Account, as)
    const r = repos.get(repo)
    if (r) {
      r.busy_until = Math.max(r.busy_until, now() + BUSY_FOR_S)
      r.next = Math.min(r.next, now() + BUSY_S)
    }
    return { account: as, ...out }
  })

const target = {
  number: Schema.Int,
  repo: Schema.optionalKey(Schema.String),
  account,
}

const comment = tool(
  "comment",
  {
    description: `Comment on a pull request as the user: body is the comment (Markdown). repo is owner/name (default owner/repo).${ACCOUNT_NOTE}`,
    speaks: true,
    input: Schema.Struct({ ...target, body: Schema.String }),
  },
  (input) =>
    acting(input, (repo) =>
      Effect.gen(function* commenting() {
        const made = yield* Schema.decodeUnknownEffect(Made)(
          yield* send("POST", `repos/${repo}/issues/${input.number}/comments`, {
            body: input.body,
          }),
        )
        return { id: made.id ?? null, url: made.html_url ?? null }
      }),
    ),
)

const REVIEWS = { approve: "APPROVE", request_changes: "REQUEST_CHANGES", comment: "COMMENT" }

const review = tool(
  "review",
  {
    description: `Review a pull request as the user: event approve, request_changes or comment, with body (needed unless approving). repo is owner/name (default owner/repo).${ACCOUNT_NOTE}`,
    speaks: true,
    input: Schema.Struct({
      ...target,
      event: Schema.Literals(["approve", "request_changes", "comment"]),
      body: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    acting(input, (repo) =>
      Effect.gen(function* reviewing() {
        const made = yield* Schema.decodeUnknownEffect(Made)(
          yield* send("POST", `repos/${repo}/pulls/${input.number}/reviews`, {
            event: REVIEWS[input.event],
            ...(filled(input.body) && { body: input.body }),
          }),
        )
        return { id: made.id ?? null, state: made.state ?? null, url: made.html_url ?? null }
      }),
    ),
)

const merge = tool(
  "merge",
  {
    description: `Merge a pull request as the user: method merge, squash or rebase (else the repo's default), sha the head it must still be at, title and message the merge commit's. Its entity shows merged once sensed. repo is owner/name (default owner/repo).${ACCOUNT_NOTE}`,
    speaks: true,
    input: Schema.Struct({
      ...target,
      method: Schema.optionalKey(Schema.Literals(["merge", "squash", "rebase"])),
      sha: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    acting(input, (repo) =>
      Effect.gen(function* merging() {
        const got = yield* Schema.decodeUnknownEffect(Merged)(
          yield* send("PUT", `repos/${repo}/pulls/${input.number}/merge`, {
            ...(input.method !== undefined && { merge_method: input.method }),
            ...(filled(input.sha) && { sha: input.sha }),
            ...(filled(input.title) && { commit_title: input.title }),
            ...(filled(input.message) && { commit_message: input.message }),
          }),
        )
        return {
          entity: entityOf(repo, input.number),
          merged: got.merged === true,
          sha: got.sha ?? null,
          message: got.message ?? null,
        }
      }),
    ),
)

export const app = defineApp<Emit | HostService>({
  name: NAME,
  version: "1",
  instructions: INSTRUCTIONS,
  connections: [{ provider: PROVIDER, kind: "key", label: "GitHub", scopes: [], multiple: true }],
  tools: [pr, prs, status, listAccounts, comment, review, merge, webhook(pushed)],
  events: [Pr, Heartbeat],
})
