// An account added at the core is everyone's: a turn on another machine runs on its login there,
// lent by the core. Each account's tokens are refreshed in one place only, its home at the core, so
// a refresh token, good once, is never spent by two (both CLIs rotate them on refresh). A machine
// it's lent to gets an access token and nothing to refresh it with.
//
// Claude Code: the core refreshes the login itself (Claude Code's own refresh, against its token
// endpoint) and writes it back where the CLI keeps it, the Keychain item for its CLAUDE_CONFIG_DIR
// (`security`, as Claude Code writes it) or `.credentials.json`; every session on it, at home and
// away, gets the access token on fd 3 (CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), so no CLI ever
// refreshes it. A refresh revokes the access token it replaces, so a home it's lent to keeps the
// current one too, without the refresh token, in its `.credentials.json` and, on a Mac, its Keychain
// item: a session refused on the one it started with takes that up (Claude Code's 401 recovery reads
// the login's store) and its turn goes on. Codex: its home refreshes itself (`account/read` with
// refreshToken asks it to, early); a machine it's lent to gets its auth.json without the refresh
// token, in a home of its own.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { userInfo } from "node:os"
import path from "node:path"
import { writeFileAtomic } from "@switch/brain/files"
import { Cause, Effect, Option, Redacted, Result, Schema, Semaphore } from "effect"

import { DROP as CODEX_DROP } from "./codex.ts"
import { NO_TURNS, guarded, providerOf } from "./hosts.ts"
import type { Credential, Host, Machine } from "./hosts.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A Claude access token is refreshed with less than this left: it lasts about 8 hours. */
const CLAUDE_REFRESH_BEFORE = 4 * HOUR
/** A Codex home is asked to refresh with less than this left of its access token (about 10 days). */
const CODEX_REFRESH_BEFORE = 48 * HOUR

// Claude Code's own OAuth client and token endpoint.
const CLAUDE_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const CLAUDE_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"

const Json = Schema.Record(Schema.String, Schema.Unknown)
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Json))
const ClaudeOauth = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.String,
  expiresAt: Schema.Number,
  scopes: Schema.optionalKey(Schema.Array(Schema.String)),
})
const decodeOauth = Schema.decodeUnknownOption(ClaudeOauth)
const Refreshed = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.Number,
  refresh_token_expires_in: Schema.optionalKey(Schema.Number),
  scope: Schema.optionalKey(Schema.String),
})

const locks = new Map<string, Semaphore.Semaphore>()
const locked = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => {
  let semaphore = locks.get(key)
  if (semaphore === undefined) {
    semaphore = Semaphore.makeUnsafe(1)
    locks.set(key, semaphore)
  }
  return semaphore.withPermit(effect)
}

const run = (argv: readonly string[], input?: string) =>
  Effect.promise(async () => {
    const child = Bun.spawn([...argv], {
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "ignore",
    })
    if (input !== undefined && child.stdin) {
      const { stdin } = child
      // A child gone before it read its input breaks the pipe (EPIPE): its code tells, and the
      // error, unheard, would end the core.
      void (async () => {
        try {
          await stdin.write(input)
          await stdin.end()
        } catch {
          // Gone: see above.
        }
      })()
    }
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
    return { out: out.trim(), code }
  })

/** The Keychain item Claude Code keeps a CLAUDE_CONFIG_DIR's login in. */
const claudeService = (configDir: string) =>
  `Claude Code-credentials-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`

interface Stored {
  readonly where: "keychain" | "file"
  readonly whole: typeof Json.Type
  /** `claudeAiOauth` whole, and what's read of it. */
  readonly inner: typeof Json.Type
  readonly oauth: typeof ClaudeOauth.Type
}
const decodeObject = Schema.decodeUnknownOption(Json)

const parseStored = (raw: string, where: Stored["where"]): Stored | null => {
  const whole = Option.orElse(decodeJson(raw), () =>
    /^[0-9a-f]+$/u.test(raw)
      ? decodeJson(Buffer.from(raw, "hex").toString("utf-8"))
      : Option.none(),
  )
  if (Option.isNone(whole)) {
    return null
  }
  const inner = decodeObject(whole.value.claudeAiOauth)
  const oauth = decodeOauth(whole.value.claudeAiOauth)
  return Option.isSome(inner) && Option.isSome(oauth)
    ? { where, whole: whole.value, inner: inner.value, oauth: oauth.value }
    : null
}

const readClaude = (configDir: string) =>
  Effect.gen(function* reading() {
    if (process.platform === "darwin") {
      const said = yield* run([
        "/usr/bin/security",
        "find-generic-password",
        "-a",
        userInfo().username,
        "-s",
        claudeService(configDir),
        "-w",
      ])
      if (said.code === 0 && said.out !== "") {
        return parseStored(said.out, "keychain")
      }
    }
    const file = path.join(configDir, ".credentials.json")
    return existsSync(file) ? parseStored(readFileSync(file, "utf-8"), "file") : null
  })

const writeClaude = (configDir: string, where: Stored["where"], whole: typeof Json.Type) =>
  Effect.gen(function* writing() {
    const text = JSON.stringify(whole)
    if (where === "file") {
      writeFileAtomic(path.join(configDir, ".credentials.json"), text, { mode: 0o600 })
      return true
    }
    // On stdin, as Claude Code writes it: never on a command line.
    const hex = Buffer.from(text, "utf-8").toString("hex")
    const said = yield* run(
      ["/usr/bin/security", "-i"],
      `add-generic-password -U -a "${userInfo().username}" -s "${claudeService(configDir)}" -X "${hex}"\n`,
    )
    return said.code === 0
  })

/** A refresh the provider turned down, or that never reached it: what it said, never a token. */
class RefreshFailedError extends Error {
  /** How long it asked to be left alone (`Retry-After`), in ms; 0 when it didn't say. */
  readonly retryAfter: number
  /** The provider's HTTP status; 0 when it gave none (a timeout, a network error). */
  readonly status: number
  constructor(message: string, retryAfter = 0, status = 0) {
    super(message)
    this.name = "RefreshFailedError"
    this.retryAfter = retryAfter
    this.status = status
  }
}

const retryAfterOf = (response: Response) => {
  const said = response.headers.get("retry-after") ?? ""
  const seconds = Number(said)
  if (said !== "" && Number.isFinite(seconds)) {
    return seconds * 1000
  }
  const at = Date.parse(said)
  return Number.isNaN(at) ? 0 : Math.max(0, at - Date.now())
}

const refreshClaude = (oauth: typeof ClaudeOauth.Type) =>
  Effect.tryPromise({
    try: async () => {
      const response = await fetch(CLAUDE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: oauth.refreshToken,
          client_id: CLAUDE_CLIENT_ID,
          ...(oauth.scopes !== undefined && { scope: oauth.scopes.join(" ") }),
        }),
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        // Its status and error (`429 rate_limit_error`, `400 invalid_grant`), never a token.
        const text = await response.text()
        const said = text.replaceAll(/\s+/gu, " ").slice(0, 200)
        throw new RefreshFailedError(
          `${String(response.status)} ${said}`,
          retryAfterOf(response),
          response.status,
        )
      }
      return Schema.decodeUnknownSync(Refreshed)(await response.json())
    },
    // What went wrong, by name: a status and the provider's words, a timeout, a network error.
    catch: (e) =>
      e instanceof RefreshFailedError
        ? e
        : new RefreshFailedError(e instanceof Error ? `${e.name}: ${e.message}` : String(e)),
  })

/**
 * A refreshed login the Keychain didn't take, kept beside its CLAUDE_CONFIG_DIR until it does: the
 * refresh rotated its token, so it's the only copy of the login, and a restart mustn't lose it.
 */
const heldFile = (configDir: string) => path.join(configDir, ".credentials.held.json")

const Held = Schema.Struct({ where: Schema.Literals(["keychain", "file"]), whole: Json })
const decodeHeld = Schema.decodeUnknownOption(Schema.fromJsonString(Held))

/** The login held for `configDir`, if one is; one that won't parse is left where it is. */
const heldOf = (configDir: string) =>
  Effect.gen(function* reading() {
    const file = heldFile(configDir)
    if (!existsSync(file)) {
      return null
    }
    const h = decodeHeld(readFileSync(file, "utf-8"))
    const stored = Option.isSome(h)
      ? parseStored(JSON.stringify(h.value.whole), h.value.where)
      : null
    if (stored === null) {
      yield* Effect.logError(`Claude login: ${file} doesn't parse`)
    }
    return stored
  })

const hold = (configDir: string, kept: Stored) => {
  writeFileAtomic(heldFile(configDir), JSON.stringify({ where: kept.where, whole: kept.whole }), {
    mode: 0o600,
  })
}

const release = (configDir: string) => {
  rmSync(heldFile(configDir), { force: true })
}

const credentialOf = (oauth: typeof ClaudeOauth.Type): Credential => ({
  secret: Redacted.make(oauth.accessToken),
  until: oauth.expiresAt,
})

interface Lendable {
  readonly credential: Credential
  /** `claudeAiOauth` whole, as it stands now. */
  readonly inner: typeof Json.Type
}

type Homes = Map<string, { readonly machine: Machine; readonly home: string }>
/** Where each Claude login is lent, by its CLAUDE_CONFIG_DIR: each machine's home of it, by machine. */
const lentHomes = new Map<string, Homes>()
/** The token each lent home holds, by machine and home: when it lapses. */
const lentUntil = new Map<string, number>()
/** Lends missed in a row, by machine. */
const unlent = new Map<string, number>()
/** Lends missed in a row to a machine that's heard, past which it's trouble. */
const UNLENT_TROUBLE = 3

/**
 * On a Mac, Claude Code reads a login from its CLAUDE_CONFIG_DIR's Keychain item before its
 * `.credentials.json`, and makes that item itself once it saves the login there: a lent home's item,
 * left on the token a refresh revoked, would shadow the current one in the file, and its 401
 * recovery would take up the revoked one again. So the item holds the current token too, written
 * as Claude Code writes it (on stdin, never on a command line).
 */
const lendToKeychain = (machine: Machine, home: string, text: string) =>
  machine.provides.includes("macos")
    ? Effect.gen(function* keychain() {
        let code = yield* addToKeychain(machine, home, text)
        // 45 is errSecDuplicateItem (-25299): `-U` found no item to update, and one was there by the
        // time it added its own, made meanwhile (by Claude Code there): it's updated now.
        for (let tries = 1; code === DUPLICATE && tries < 3; tries += 1) {
          yield* Effect.sleep("200 millis")
          code = yield* addToKeychain(machine, home, text)
        }
        return code === 0 ? undefined : yield* Effect.fail(new Error(`security exited ${code}`))
      })
    : Effect.void

/** `security`'s exit code for errSecDuplicateItem (-25299, its low byte). */
const DUPLICATE = 45

/** The login's Keychain item on `machine`, added or updated: `security`'s exit code. */
const addToKeychain = (machine: Machine, home: string, text: string) =>
  Effect.gen(function* keychain() {
    const user = machine.env.USER ?? path.basename(machine.home)
    const hex = Buffer.from(text, "utf-8").toString("hex")
    // At its normal priority: a turn's token waits on it, and right after a deploy the Mac is at
    // its busiest (every extension restarting), when a clamped one waited out the lend's 10 s.
    const proc = yield* machine.spawn(["/usr/bin/security", "-i"], {
      cwd: machine.home,
      env: machine.env,
      urgent: true,
    })
    proc.write(`add-generic-password -U -a "${user}" -s "${claudeService(home)}" -X "${hex}"\n`)
    proc.end()
    const [code] = yield* Effect.promise(
      async () =>
        await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]),
    )
    return code
  })

/** A lent home given the login's current access token, unless it holds it already. */
const lendTo = (machine: Machine, home: string, login: Lendable) => {
  const key = `${machine.id}\n${home}`
  const oauth = Object.fromEntries(
    Object.entries(login.inner).filter(
      ([k]) => k !== "refreshToken" && k !== "refreshTokenExpiresAt",
    ),
  )
  const text = JSON.stringify({ claudeAiOauth: oauth })
  const lend = machine.writeFile(path.join(home, ".credentials.json"), text, true).pipe(
    Effect.andThen(lendToKeychain(machine, home, text)),
    // A machine whose link is down gets it as its next session starts.
    Effect.timeout("10 seconds"),
    Effect.andThen(
      Effect.sync(() => {
        lentUntil.set(key, login.credential.until)
        unlent.delete(machine.id)
      }),
    ),
    // Not lent now is lent as its next session there starts (`lentUntil` isn't moved): a Mac
    // falling asleep or just waking misses one now and then, which is only logged. Trouble is a
    // machine heard but missing every lend.
    Effect.catchCause((cause) =>
      Effect.gen(function* missed() {
        const missedNow = (unlent.get(machine.id) ?? 0) + 1
        unlent.set(machine.id, missedNow)
        const why = Cause.pretty(cause).split("\n")[0] ?? ""
        yield* missedNow >= UNLENT_TROUBLE && machine.reachable?.() !== false
          ? Effect.logWarning(
              `Claude login: lending to ${machine.id} failed ${String(missedNow)} times in a row: ${why}`,
            )
          : Effect.logInfo(`Claude login: not lent to ${machine.id} now: ${why}`)
      }),
    ),
  )
  // One at a time to each home: sessions starting together there, and a refresh, all lend it, and
  // two `security` writes to one item at once can collide.
  return locked(
    `lend\n${key}`,
    Effect.suspend(() => (lentUntil.get(key) === login.credential.until ? Effect.void : lend)),
  )
}

/** A core beside the live one (a deploy's canary, a restore's check): it never refreshes a login. */
const readOnlyLogins = () => process.env.SWITCH_CANARY === "true"

/**
 * A Claude login refreshed: null when it can't be now, or here. A canary (or a restore's check)
 * reads the live logins but is stopped seconds after it starts: a refresh it began would rotate the
 * login's one refresh token and be lost with it, leaving the live core a revoked one. Only the live
 * core refreshes.
 */
/** Logins being read or refreshed now: a core stopping waits for them (`loginsSettled`). */
const busy = { logins: 0 }

/**
 * Once every refresh under way has been saved, or 20 s: a core stopping (a deploy's swap) waits on
 * it, since a refresh cut off after the provider rotated its token and before it was saved leaves
 * the login a revoked token, and the core that starts next spends it again.
 */
export const loginsSettled = Effect.gen(function* settling() {
  const until = Date.now() + 20_000
  while (busy.logins > 0 && Date.now() < until) {
    yield* Effect.sleep("100 millis")
  }
})

/**
 * A refresh under way, marked beside its login before it's sent: one still marked when the login
 * is read next was cut off (the process stopped) after it may have rotated the token, unsaved.
 */
const refreshingFile = (configDir: string) => path.join(configDir, ".credentials.refreshing")

const fingerprint = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16)

const markRefreshing = (configDir: string, oauth: typeof ClaudeOauth.Type) => {
  writeFileAtomic(
    refreshingFile(configDir),
    JSON.stringify({ at: Date.now(), token: fingerprint(oauth.refreshToken), pid: process.pid }),
    { mode: 0o600 },
  )
}

const unmarkRefreshing = (configDir: string) => {
  rmSync(refreshingFile(configDir), { force: true })
}

/** A refresh of this very token cut off before it was saved, as its mark says; it's cleared. */
const cutOff = (configDir: string, oauth: typeof ClaudeOauth.Type) =>
  Effect.gen(function* checking() {
    const file = refreshingFile(configDir)
    if (!existsSync(file)) {
      return
    }
    const said = decodeJson(readFileSync(file, "utf-8"))
    unmarkRefreshing(configDir)
    const mark = Option.isSome(said) ? said.value : {}
    if (mark.token === fingerprint(oauth.refreshToken)) {
      const at = typeof mark.at === "number" ? new Date(mark.at).toISOString() : "?"
      const how =
        mark.pid === process.pid
          ? "got no answer (a timeout or network error)"
          : "was cut off before it was saved (the core stopped mid-refresh)"
      yield* Effect.logError(
        `Claude login: ${path.basename(configDir)}: a refresh begun at ${at} ${how}; the provider may have rotated its token, leaving this one revoked`,
      )
    }
  })

/**
 * When each login may be refreshed again after one failed, by CLAUDE_CONFIG_DIR. Its access token
 * still has hours left, so a refresh turned down (rate limited, the provider down) waits rather than
 * being tried again by every turn, lend and check that reads it, which keeps the limit hit.
 */
const refreshAfter = new Map<string, number>()
/** How long a failed refresh waits before the next, unless the provider says longer. */
const REFRESH_RETRY = 5 * MINUTE
/** The longest it waits, and how close to the token's end it stops waiting. */
const REFRESH_RETRY_MAX = 30 * MINUTE

/**
 * Refresh tokens the provider said are over (`invalid_grant`: expired or revoked), by
 * CLAUDE_CONFIG_DIR, as a fingerprint: never sent again, so the failure is said once, not at every
 * retry until the access token lapses. A sign-in again brings a new token, which refreshes.
 */
const deadRefresh = new Map<string, string>()

/**
 * How long before its sign-in ends a login says so. A Claude refresh token lasts about a month from
 * signing in, and refreshing doesn't extend it (`refresh_token_expires_in` only counts down): Dec 20,
 * a login in daily use found its sign-in over only when a refresh was turned down, hours before its
 * access token lapsed.
 */
const SIGN_IN_ENDING = 3 * 24 * HOUR
/** Sign-ins already said to be ending, by CLAUDE_CONFIG_DIR, as their refresh token's fingerprint. */
const saidEnding = new Map<string, string>()

/** Its sign-in ends soon: said once a token, so it's signed in again before turns lose it. */
const ending = (configDir: string, inner: typeof Json.Type, oauth: typeof ClaudeOauth.Type) =>
  Effect.gen(function* warning() {
    const until = inner.refreshTokenExpiresAt
    const token = fingerprint(oauth.refreshToken)
    if (
      typeof until !== "number" ||
      until - Date.now() > SIGN_IN_ENDING ||
      saidEnding.get(configDir) === token
    ) {
      return
    }
    saidEnding.set(configDir, token)
    yield* Effect.logWarning(
      `Claude login: ${path.basename(configDir)}: its sign-in ends ${new Date(until).toISOString().slice(0, 10)}, and refreshing doesn't extend it: sign it in again before then (Add account with its email)`,
    )
  })

const refreshed = (configDir: string, oauth: typeof ClaudeOauth.Type) =>
  Effect.gen(function* refreshing() {
    const now = Date.now()
    if (
      readOnlyLogins() ||
      now < (refreshAfter.get(configDir) ?? 0) ||
      deadRefresh.get(configDir) === fingerprint(oauth.refreshToken)
    ) {
      return null
    }
    markRefreshing(configDir, oauth)
    const fresh = yield* Effect.result(refreshClaude(oauth))
    if (Result.isSuccess(fresh)) {
      refreshAfter.delete(configDir)
      return fresh.success
    }
    // Turned down by the provider, nothing was rotated; one that never got an answer may have been.
    if (fresh.failure.status !== 0) {
      unmarkRefreshing(configDir)
    }
    if (fresh.failure.status === 400 && fresh.failure.message.includes("invalid_grant")) {
      deadRefresh.set(configDir, fingerprint(oauth.refreshToken))
      yield* Effect.logError(
        `Claude login: ${path.basename(configDir)}: its sign-in is over (${fresh.failure.message}); it takes turns until its access token lapses at ${new Date(oauth.expiresAt).toISOString()}, then none until it's signed in again (Add account with its email)`,
      )
      return null
    }
    const wait = Math.min(Math.max(REFRESH_RETRY, fresh.failure.retryAfter), REFRESH_RETRY_MAX)
    refreshAfter.set(configDir, Math.min(now + wait, oauth.expiresAt - 10 * MINUTE))
    yield* Effect.logWarning(
      `Claude login: refresh failed: ${path.basename(configDir)}: ${fresh.failure.message}`,
    )
    return null
  })

/**
 * A Claude login as it stands, refreshed first when its access token has under four hours left;
 * null when the login has none, or it lapses within minutes and can't be refreshed now.
 */
const claudeLogin = (configDir: string) =>
  locked(
    configDir,
    // Refreshed and saved as one: a restart between the two would lose the rotated token.
    Effect.uninterruptible(
      Effect.gen(function* refreshing() {
        busy.logins += 1
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            busy.logins -= 1
          }),
        )
        // A refresh the Keychain didn't take is still the login: it's saved before anything else.
        const unsaved = yield* heldOf(configDir)
        if (unsaved !== null && (yield* writeClaude(configDir, unsaved.where, unsaved.whole))) {
          release(configDir)
        }
        const stored = (yield* heldOf(configDir)) ?? (yield* readClaude(configDir))
        if (stored === null) {
          return null
        }
        yield* cutOff(configDir, stored.oauth)
        yield* ending(configDir, stored.inner, stored.oauth)
        const now = Date.now()
        const kept: Lendable = { credential: credentialOf(stored.oauth), inner: stored.inner }
        if (stored.oauth.expiresAt - now > CLAUDE_REFRESH_BEFORE) {
          return kept
        }
        const r = yield* refreshed(configDir, stored.oauth)
        if (r === null) {
          return stored.oauth.expiresAt - now > 5 * MINUTE ? kept : null
        }
        const oauth = {
          ...stored.inner,
          accessToken: r.access_token,
          refreshToken: r.refresh_token ?? stored.oauth.refreshToken,
          expiresAt: now + r.expires_in * 1000,
          ...(r.refresh_token_expires_in !== undefined && {
            refreshTokenExpiresAt: now + r.refresh_token_expires_in * 1000,
          }),
          ...(r.scope !== undefined && { scopes: r.scope.split(" ").filter((s) => s !== "") }),
        }
        // Written back only over the login it was refreshed from.
        const again = (yield* heldOf(configDir)) ?? (yield* readClaude(configDir))
        if (again?.oauth.refreshToken === stored.oauth.refreshToken) {
          const whole = { ...again.whole, claudeAiOauth: oauth }
          let saved = yield* writeClaude(configDir, again.where, whole)
          for (let tries = 1; !saved && tries < 3; tries += 1) {
            yield* Effect.sleep("1 second")
            saved = yield* writeClaude(configDir, again.where, whole)
          }
          const unsavedLogin = parseStored(JSON.stringify(whole), again.where)
          if (saved) {
            release(configDir)
            unmarkRefreshing(configDir)
          } else if (unsavedLogin !== null) {
            yield* Effect.logError("Claude login: refreshed but not saved; held beside it")
            yield* Effect.ignore(
              Effect.try(() => {
                hold(configDir, unsavedLogin)
              }),
              { log: "Error", message: "Claude login: couldn't hold it" },
            )
          }
        }
        const login: Lendable = {
          credential: { secret: Redacted.make(r.access_token), until: oauth.expiresAt },
          inner: oauth,
        }
        // The token it replaced is revoked: sessions on it, wherever it's lent, take this one up, in
        // the background, so the turn that refreshed it never waits on another machine. One not heard
        // (asleep) is left out: it's lent as its next session starts.
        yield* Effect.forkDetach(
          Effect.forEach(
            [...(lentHomes.get(configDir)?.values() ?? [])].filter(
              ({ machine }) => machine.reachable?.() !== false,
            ),
            ({ machine, home }) => lendTo(machine, home, login),
            { concurrency: "unbounded", discard: true },
          ),
        )
        yield* Effect.logInfo(`Claude login: ${path.basename(configDir)} refreshed`)
        return login
      }).pipe(Effect.scoped),
    ),
  )

/**
 * A Claude login's access token, refreshed first when it has under four hours left; null when the
 * login has none, or it lapses within minutes and can't be refreshed now.
 */
export const claudeCredential = (configDir: string) =>
  Effect.map(claudeLogin(configDir), (login) => login?.credential ?? null)

/** When a JWT lapses, in ms; 0 when it doesn't say. */
const expiryOf = (jwt: string) => {
  const payload = decodeJson(Buffer.from(jwt.split(".").at(1) ?? "", "base64url").toString("utf-8"))
  const exp = Option.isSome(payload) ? payload.value.exp : undefined
  return typeof exp === "number" ? exp * 1000 : 0
}

const readCodex = (home: string) => {
  const file = path.join(home, "auth.json")
  if (!existsSync(file)) {
    return null
  }
  const whole = decodeJson(readFileSync(file, "utf-8"))
  if (Option.isNone(whole)) {
    return null
  }
  const tokens = decodeObject(whole.value.tokens)
  const access = Option.isSome(tokens) ? tokens.value.access_token : undefined
  return Option.isSome(tokens) && typeof access === "string"
    ? { whole: whole.value, tokens: tokens.value, until: expiryOf(access) }
    : null
}

/** Codex refreshes its login at home, through its own app server, as `account/read` asks. */
const refreshCodex = (owner: Host, home: string) =>
  Effect.gen(function* asking() {
    const proc = yield* owner.machine.spawn(["codex", "app-server"], {
      cwd: home,
      env: { ...guarded(owner.machine, CODEX_DROP), CODEX_HOME: home },
    })
    const done = (async () => {
      let pending = ""
      for await (const chunk of proc.stdout) {
        pending += new TextDecoder().decode(chunk)
        const rows = pending.split("\n")
        pending = rows.pop() ?? ""
        for (const row of rows) {
          const frame = decodeJson(row)
          const id = Option.isSome(frame) ? frame.value.id : undefined
          if (id === 1) {
            proc.write(`${JSON.stringify({ method: "initialized" })}\n`)
            proc.write(
              `${JSON.stringify({ id: 2, method: "account/read", params: { refreshToken: true } })}\n`,
            )
          }
          if (id === 2) {
            return
          }
        }
      }
    })()
    proc.write(
      `${JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "switch", version: "0.0.0" } } })}\n`,
    )
    yield* Effect.promise(async () => {
      await done
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.ignore,
      Effect.ensuring(
        Effect.sync(() => {
          proc.kill()
        }),
      ),
    )
  })

/** A Codex login's auth.json to lend: its access token without the refresh token. */
const codexAuth = (owner: Host, home: string) =>
  locked(
    home,
    Effect.gen(function* lending() {
      let auth = readCodex(home)
      if (auth !== null && auth.until - Date.now() < CODEX_REFRESH_BEFORE) {
        yield* refreshCodex(owner, home)
        auth = readCodex(home)
      }
      if (auth === null || auth.until - Date.now() < HOUR) {
        return null
      }
      return JSON.stringify({
        ...auth.whole,
        tokens: { ...auth.tokens, refresh_token: "" },
        last_refresh: new Date().toISOString(),
      })
    }),
  )

/** A login the core keeps, as its host at home: a Claude one runs on the token the core keeps fresh. */
export const ownedHost = (host: Host): Host =>
  providerOf(host) === "claude" && host.configDir !== undefined
    ? { ...host, token: claudeCredential(host.configDir) }
    : host

/** `owner`'s account lent to `machine`, in a home of its own there; null for a provider that isn't. */
export const lentHost = (owner: Host, machine: Machine): Host | null => {
  const provider = providerOf(owner)
  const { configDir } = owner
  if (configDir === undefined || (provider !== "claude" && provider !== "codex")) {
    return null
  }
  const home = path.join(
    machine.dir ?? path.join(machine.home, ".switch"),
    "accounts",
    provider,
    owner.id,
  )
  const lent = {
    id: `${machine.id}:${owner.id}`,
    provider,
    configDir: home,
    account: owner.id,
    lent: true,
  } as const
  if (provider === "claude") {
    const homes: Homes = lentHomes.get(configDir) ?? new Map()
    homes.set(machine.id, { machine, home })
    lentHomes.set(configDir, homes)
    const token = Effect.gen(function* lending() {
      const login = yield* claudeLogin(configDir)
      if (login === null) {
        return null
      }
      // The turn takes its token on fd 3, so it never waits on the lend: the home's copy (Claude
      // Code's fallback on a 401) follows in the background, behind any lend to that home under
      // way. Dec 10, a turn sat 8.6 s behind a lend made as the Mac linked after a deploy.
      yield* Effect.forkDetach(lendTo(machine, home, login))
      return login.credential
    })
    // Lent as it links (again, waking): a refresh while it slept left it the token that refresh
    // revoked. Skipped when it holds the current one already (`lentUntil`).
    if (machine.reachable?.() !== false && !machine.provides.includes(NO_TURNS)) {
      Effect.runFork(Effect.ignore(token))
    }
    return { ...lent, machine, token }
  }
  // Each process there starts on the login as it stands now.
  const provision = Effect.gen(function* provisioning() {
    const text = yield* codexAuth(owner, configDir)
    if (text !== null) {
      yield* machine.writeFile(path.join(home, "auth.json"), text, true)
    }
  })
  return {
    ...lent,
    machine: {
      ...machine,
      spawn: (argv, options) => Effect.andThen(provision, machine.spawn(argv, options)),
    },
  }
}

const readJson = (file: string): Record<string, unknown> => {
  try {
    const got = decodeJson(readFileSync(file, "utf-8"))
    return Option.isSome(got) ? got.value : {}
  } catch {
    return {}
  }
}
const text = (v: unknown) => (typeof v === "string" ? v : "")

/**
 * Who a login in `home` is, as its CLI keeps it there: Claude's `oauthAccount` email, Codex's ID
 * token's email; "" when it doesn't say. Read from the files, so a signed-out login says too.
 */
export const loginEmail = (provider: string, home: string): string => {
  if (provider === "claude") {
    const account = readJson(path.join(home, ".claude.json")).oauthAccount
    return typeof account === "object" && account !== null
      ? text(Reflect.get(account, "emailAddress")).toLowerCase()
      : ""
  }
  if (provider === "codex") {
    const { tokens } = readJson(path.join(home, "auth.json"))
    const jwt =
      typeof tokens === "object" && tokens !== null ? text(Reflect.get(tokens, "id_token")) : ""
    const claims = decodeJson(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf-8"))
    return Option.isSome(claims) ? text(claims.value.email).toLowerCase() : ""
  }
  return ""
}

/** Whether a login in `home` holds a credential at all (signed in or lapsed). */
export const hasLogin = (provider: string, home: string) =>
  Effect.gen(function* checking() {
    if (provider === "claude") {
      return (yield* readClaude(home)) !== null
    }
    return existsSync(path.join(home, "auth.json"))
  })

/** A Claude login's Keychain item, gone with it (its home removed without signing out). */
export const forgetLogin = (provider: string, home: string) =>
  provider === "claude" && process.platform === "darwin"
    ? Effect.asVoid(
        run([
          "/usr/bin/security",
          "delete-generic-password",
          "-a",
          userInfo().username,
          "-s",
          claudeService(home),
        ]),
      )
    : Effect.void

/**
 * The login signed in at `from` made `to`'s, in place: `to`'s sessions and settings stay, its
 * credential and who it is are `from`'s. Refreshes of `to` wait for it. False when `from` has none.
 */
export const moveLogin = (provider: string, from: string, to: string) =>
  locked(
    to,
    Effect.gen(function* moving() {
      if (provider === "claude") {
        const stored = yield* readClaude(from)
        if (
          stored === null ||
          !(yield* writeClaude(
            to,
            process.platform === "darwin" ? "keychain" : "file",
            stored.whole,
          ))
        ) {
          return false
        }
        release(to)
        const account = readJson(path.join(from, ".claude.json")).oauthAccount
        if (account !== undefined) {
          const file = path.join(to, ".claude.json")
          writeFileAtomic(
            file,
            JSON.stringify({ ...readJson(file), oauthAccount: account }, null, 2),
            { mode: 0o600 },
          )
        }
        return true
      }
      const file = path.join(from, "auth.json")
      if (!existsSync(file)) {
        return false
      }
      writeFileAtomic(path.join(to, "auth.json"), readFileSync(file, "utf-8"), { mode: 0o600 })
      return true
    }),
  )
