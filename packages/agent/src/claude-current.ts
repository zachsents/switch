// Claude Code kept current on every machine a host runs on. It updates itself only in a terminal
// session; under `claude -p`, which is all Switch starts, it never looks. A machine nobody opened
// `claude` on sat on Dec 7's version for two weeks, where `opus` was still the model before (Dec 21).
// So each host runs `claude update`, the native installer's own: a new version lands beside the old
// one, `~/.local/bin/claude` moves to it in one step, and a version still running is kept. A turn
// goes on with the program it started; the next one starts the new. A machine with no network doesn't
// look: a laptop asleep wakes now and then without one (Dec 27: 87 failed looks came in at once).
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Effect } from "effect"

import { reportError } from "@switch/brain"

import { DROP } from "./claude.ts"
import { cliCommand, cliDirectory } from "./managed-cli.ts"

/** The first look, once a starting host has settled. */
const FIRST_MS = 3 * 60_000
const EVERY_MS = 60 * 60_000
const RETRY_MS = 10 * 60_000
/** A download on a slow link. */
const UPDATE_MS = 10 * 60_000
/** This much of failing looks, each standing for the wait to the next, is a fault: time asleep or
 * offline has none, so it doesn't count. */
const STALE_MS = 24 * 60 * 60_000

type Env = Readonly<Record<string, string | undefined>>

const on = (value: unknown) =>
  value !== undefined && value !== "" && value !== "0" && value !== "false"

/** Whether the user turned Claude Code's updates off, in the environment or its settings. */
const turnedOff = (env: Env) => {
  let settings: unknown = null
  try {
    settings = JSON.parse(
      readFileSync(path.join(env.HOME ?? homedir(), ".claude", "settings.json"), "utf-8"),
    )
  } catch {
    // None there, or not readable: nothing said.
  }
  const own: unknown =
    typeof settings === "object" && settings !== null && "env" in settings ? settings.env : null
  const said = new Map<string, unknown>(
    typeof own === "object" && own !== null ? Object.entries(own) : [],
  )
  return ["DISABLE_AUTOUPDATER", "DISABLE_UPDATES"].some((k) => on(env[k]) || on(said.get(k)))
}

/**
 * Whether a program is the native installer's, or Switch's own copy of it: the installs whose
 * update leaves the running version in place. npm's and Homebrew's replace it, so they're the
 * user's to update.
 */
const native = (program: string, state: string) =>
  /[/\\]claude[/\\]versions[/\\]/u.test(program) ||
  path.dirname(program) === cliDirectory(realpathSync(state))

const ran = async (argv: readonly string[], env: Record<string, string>) => {
  const child = Bun.spawn([...argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
    timeout: UPDATE_MS,
    killSignal: "SIGKILL",
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) {
    throw new Error(`${argv.slice(1).join(" ")} exited ${code}: ${(err || out).trim().slice(-600)}`)
  }
  return out.trim()
}

export type Updated =
  | { readonly state: "skipped"; readonly why: "missing" | "off" | "not native" }
  | { readonly state: "current"; readonly version: string }
  | { readonly state: "updated"; readonly from: string; readonly version: string }

/** Updates this machine's Claude Code once, the one its turns start (`cliCommand`). */
export const updateClaude = async (state: string, given: Env = process.env): Promise<Updated> => {
  const command = cliCommand(state, "claude", given.PATH)
  if (command === null) {
    return { state: "skipped", why: "missing" }
  }
  if (turnedOff(given)) {
    return { state: "skipped", why: "off" }
  }
  if (!native(realpathSync(command), state)) {
    return { state: "skipped", why: "not native" }
  }
  const env = Object.fromEntries(
    Object.entries(given).filter(
      (kv): kv is [string, string] => kv[1] !== undefined && !DROP.test(kv[0]),
    ),
  )
  const from = await ran([command, "--version"], env)
  await ran([command, "update"], env)
  // Asked again as a turn would find it: an update of Switch's own copy lands in ~/.local/bin.
  const version = await ran([cliCommand(state, "claude", given.PATH) ?? command, "--version"], env)
  return version === from ? { state: "current", version } : { state: "updated", from, version }
}

/** The looks that failed since one worked, kept over the host's restarts: a deploy restarts it
 * several times a day. */
const failedIn = (file: string) => {
  try {
    return Number(readFileSync(file, "utf-8"))
  } catch {
    return 0
  }
}

const lineOf = (u: Updated) => {
  if (u.state === "updated") {
    return `Claude Code updated: ${u.from} to ${u.version}`
  }
  return u.state === "current"
    ? `Claude Code is current: ${u.version}`
    : `Claude Code isn't kept current here: ${u.why}`
}

export interface Keeping {
  readonly first: number
  readonly every: number
  readonly retry: number
  readonly stale: number
  readonly update: () => Promise<Updated>
  /** Whether the machine has no network now. */
  readonly offline: Effect.Effect<boolean>
  readonly report: typeof reportError
}

/** Looks every hour while its host runs online; a day of looks that failed is reported. */
export const keepClaudeCurrent = (state: string, given: Partial<Keeping> = {}) =>
  Effect.gen(function* keeping() {
    const k: Keeping = {
      first: FIRST_MS,
      every: EVERY_MS,
      retry: RETRY_MS,
      stale: STALE_MS,
      update: async () => await updateClaude(state),
      offline: Effect.succeed(false),
      report: reportError,
      ...given,
    }
    const file = path.join(state, "host", "claude-current")
    let said = ""
    let reported = 0
    const worked = (u: Updated) =>
      Effect.gen(function* working() {
        writeFileSync(file, "")
        const line = lineOf(u)
        if (line !== said) {
          said = line
          yield* Effect.logInfo(line)
        }
        return k.every
      })
    const failing = (reason: string) =>
      Effect.gen(function* failure() {
        // The network went during the look.
        if (yield* k.offline) {
          return k.retry
        }
        const failed = failedIn(file) + 1
        writeFileSync(file, String(failed))
        said = ""
        yield* Effect.logWarning(`Claude Code didn't update: ${reason}`)
        const now = Date.now()
        // Said again each day it lasts, so its surprise stays open as long as it's so.
        if (failed * k.retry >= k.stale && now - reported >= k.stale) {
          reported = now
          k.report({
            surface: "host",
            kind: "error",
            message: "Claude Code didn't update for a day",
            stack: reason,
          })
        }
        return k.retry
      })
    const tried = Effect.tryPromise({
      try: k.update,
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.matchEffect({ onSuccess: worked, onFailure: failing }))
    const look = k.offline.pipe(
      Effect.flatMap((offline) => (offline ? Effect.succeed(k.retry) : tried)),
    )
    yield* Effect.sleep(k.first)
    // periodic: a new version sends no word, and Claude Code itself looks only in a terminal.
    yield* look.pipe(
      Effect.flatMap((ms) => Effect.sleep(ms * (0.9 + Math.random() * 0.2))),
      Effect.forever,
    )
  })
