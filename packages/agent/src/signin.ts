// Signing a login in where nobody is at the keyboard, as Switchboard's signin did: the provider's own
// sign-in in a terminal of its own, under the login's own home (CLAUDE_CONFIG_DIR, CODEX_HOME or
// FX_HOME, one per account, as T3 Code's instance homes). It shows a sign-in page. Claude's page
// then gives a code, which goes back to the same process: good once, and only to the process that
// showed the page. Codex and FX sign in by device: the terminal shows a code to type on the page,
// and the process ends by itself once the page has it. Nothing the terminal shows is kept but the
// address and that code: it echoes what's typed.
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import type { LoginProvider } from "@switch/models"
import { Data, Effect, Schema } from "effect"

import { DROP } from "./claude.ts"
import { DROP as CODEX_DROP } from "./codex.ts"
import { processEnv } from "./hosts.ts"
import { childEnv } from "./provider.ts"

export class SignInFailed extends Data.TaggedError("SignInFailed")<{ readonly reason: string }> {}

/** A provider's CLI, as it keeps each login in a home of its own. */
interface Cli {
  /** The variable naming the home. */
  readonly home: string
  readonly signIn: readonly string[]
  readonly signOut: readonly string[]
  readonly status: readonly string[]
  /** Whether what `status` said, and how it exited, mean signed in. */
  readonly signedIn: (said: string, code: number) => boolean
  /** The sign-in page's address, in what the terminal shows. */
  readonly page: RegExp
  /** A device sign-in's code, shown after the page to type there; none when the page gives one. */
  readonly code: RegExp | null
  /** What the child doesn't get: the parent's agent wiring, and other ways to sign it in. */
  readonly drop: RegExp
  readonly env: Readonly<Record<string, string>>
}

const json = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.optionalKey(Schema.Boolean),
      auth: Schema.optionalKey(Schema.String),
      email: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
)
const DEVICE_CODE = /(?<![A-Z0-9])[A-Z0-9]{4}-[A-Z0-9]{4,}(?![A-Z0-9])/u

const LOGINS = {
  claude: {
    home: "CLAUDE_CONFIG_DIR",
    signIn: ["auth", "login", "--claudeai"],
    signOut: ["auth", "logout"],
    status: ["auth", "status", "--json"],
    signedIn: (said) => {
      const status = json(said)
      return status._tag === "Some" && status.value.loggedIn === true
    },
    page: /https:\/\/[\w.-]+\/[\w/.-]*oauth\/authorize\?[\w%&=+.~:/?-]+/u,
    code: null,
    drop: DROP,
    env: { DISABLE_UPDATES: "1", DISABLE_AUTOUPDATER: "1" },
  },
  // `codex login --device-auth`, as T3 Code's "Run `codex login` with CODEX_HOME set to" its home.
  codex: {
    home: "CODEX_HOME",
    signIn: ["login", "--device-auth"],
    signOut: ["logout"],
    status: ["login", "status"],
    signedIn: (_said, code) => code === 0,
    page: /https:\/\/auth\.openai\.com\/[\w/?=&.%-]+/u,
    code: DEVICE_CODE,
    drop: CODEX_DROP,
    env: {},
  },
  // fx keeps its login in FX_HOME (T3 Code's provider-fx). The Gateway key in this process's
  // environment would sign every home in as one: a home's own login is its own.
  fx: {
    home: "FX_HOME",
    signIn: ["login"],
    signOut: ["logout"],
    status: ["status", "--json"],
    signedIn: (said, code) => {
      const status = json(said)
      return code === 0 && status._tag === "Some" && (status.value.auth ?? "missing") !== "missing"
    },
    page: /https:\/\/vercel\.com\/oauth\/device[\w/?=&.%-]*/u,
    code: DEVICE_CODE,
    drop: /^(?:CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_SDK|CLAUDE_PID|CLAUDE_CONFIG_DIR|CODEX_HOME|FX_HOME|AI_GATEWAY_|VERCEL_OIDC)/u,
    env: { FX_SOUND: "off", FX_AUTO_UPGRADE: "0" },
  },
} as const satisfies Readonly<Record<LoginProvider, Cli>>

const cliOf = (provider: LoginProvider): Cli => LOGINS[provider]

export interface SignIn {
  /** The provider's sign-in page, for the user. */
  readonly url: string
  /** What to type on the page; empty when the page gives a code back instead. */
  readonly code: string
  /** The code the page gave the user: signs the home in. */
  readonly finish: (code: string) => Effect.Effect<void, SignInFailed>
  readonly cancel: Effect.Effect<void>
  /** Resolves when the process is gone, however it ended. */
  readonly exited: Promise<number>
}

// No browser opens where nobody is at the keyboard; the address goes to the user instead.
// A login's home goes in its CLI's variable; null leaves the CLI in the one it uses by itself.
const env = (cli: Cli, home: string | null) =>
  childEnv({ env: processEnv() }, cli.drop, {
    BROWSER: WINDOWS ? "none" : "/usr/bin/true",
    ...cli.env,
    ...(home === null ? {} : { [cli.home]: home }),
  })

/**
 * Waits on what a sign-in's process does: `until(check, ms)` ends once `check` holds, looked at
 * each time `changed` is called (its output, its exit), or once `ms` pass.
 */
const watching = () => {
  const waiters = new Set<() => void>()
  const changed = () => {
    for (const w of waiters) {
      w()
    }
  }
  const until = (check: () => boolean, ms: number) =>
    Effect.suspend(() =>
      check()
        ? Effect.void
        : Effect.asVoid(
            Effect.callback<boolean>((resume) => {
              const stop = () => {
                clearTimeout(timer)
                waiters.delete(look)
              }
              const look = () => {
                if (check()) {
                  stop()
                  resume(Effect.succeed(true))
                }
              }
              const timer = setTimeout(() => {
                stop()
                resume(Effect.succeed(false))
              }, ms)
              waiters.add(look)
              return Effect.sync(stop)
            }),
          ),
    )
  return { changed, until }
}

const WINDOWS = process.platform === "win32"

/** A sign-in's process: what it shows goes to `heard`, what's typed to `write`. */
interface SignInProc {
  readonly exited: Promise<number>
  readonly write: (text: string) => void
  readonly close: () => void
  readonly kill: (signal?: NodeJS.Signals) => void
}

/** In a terminal of its own, as the CLIs want it. */
const inTerminal = (
  command: string,
  cli: Cli,
  home: string,
  heard: (data: Uint8Array) => void,
): SignInProc => {
  const proc = Bun.spawn([command, ...cli.signIn], {
    cwd: home,
    env: env(cli, home),
    terminal: {
      cols: 500,
      rows: 50,
      data: (_terminal, data) => {
        heard(data)
      },
    },
  })
  return {
    exited: proc.exited,
    write: (text) => {
      proc.terminal?.write(text)
    },
    close: () => {
      proc.terminal?.close()
    },
    kill: (signal) => {
      proc.kill(signal)
    },
  }
}

/**
 * On Windows, through pipes: Bun has no terminal there, and the CLIs show the page and take the code
 * on pipes as well.
 */
const piped = (
  command: string,
  cli: Cli,
  home: string,
  heard: (data: Uint8Array) => void,
): SignInProc => {
  const proc = Bun.spawn([command, ...cli.signIn], {
    cwd: home,
    env: env(cli, home),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const read = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) {
      heard(chunk)
    }
  }
  void read(proc.stdout).catch(() => null)
  void read(proc.stderr).catch(() => null)
  return {
    exited: proc.exited,
    write: (text) => {
      void (async () => {
        await proc.stdin.write(text)
        await proc.stdin.flush()
      })().catch(() => null)
    },
    close: () => {
      void (async () => {
        await proc.stdin.end()
      })().catch(() => null)
    },
    kill: (signal) => {
      proc.kill(signal)
    },
  }
}

/** Signs `provider`'s login in `home` in, with its CLI at `command`. */
export const startSignIn = (
  provider: LoginProvider,
  home: string,
  command: string,
): Effect.Effect<SignIn, SignInFailed> =>
  Effect.gen(function* starting() {
    const cli = cliOf(provider)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    const decoder = new TextDecoder()
    let shown = ""
    let done = false
    let collecting = true
    const { changed, until } = watching()
    const heard = (data: Uint8Array) => {
      if (collecting) {
        shown = (shown + decoder.decode(data, { stream: true })).slice(-65_536)
        changed()
      }
    }
    const proc = WINDOWS ? piped(command, cli, home, heard) : inTerminal(command, cli, home, heard)
    const exited = proc.exited.then((code) => {
      done = true
      proc.close()
      changed()
      return code
    })
    // Each whole once something follows it: the page, then a device sign-in's code.
    const read = () => {
      const words = Bun.stripANSI(shown)
      const page = cli.page.exec(words)
      if (page === null || page.index + page[0].length >= words.length) {
        return null
      }
      if (cli.code === null) {
        return { url: page[0], code: "" }
      }
      const after = words.slice(page.index + page[0].length)
      const code = cli.code.exec(after)
      return code === null || code.index + code[0].length >= after.length
        ? null
        : { url: page[0], code: code[0] }
    }
    const cancel = Effect.gen(function* cancelling() {
      if (!done) {
        proc.kill()
      }
      yield* until(() => done, 1000)
      if (!done) {
        proc.kill("SIGKILL")
      }
      yield* Effect.promise(async () => {
        await exited
      })
    })
    const shownPage = yield* Effect.gen(function* waiting() {
      yield* until(() => read() !== null || done, 60_000)
      const found = read()
      if (found === null) {
        return yield* new SignInFailed({ reason: "No sign-in page" })
      }
      return found
    }).pipe(Effect.onExit((exit) => (exit._tag === "Failure" ? cancel : Effect.void)))
    collecting = false
    shown = ""
    const finish = (code: string) =>
      Effect.gen(function* finishing() {
        if (cli.code !== null) {
          return yield* new SignInFailed({ reason: "No code to give" })
        }
        if (done) {
          return yield* new SignInFailed({ reason: "This sign-in ended" })
        }
        if (!/^[!-~]+$/u.test(code.trim())) {
          return yield* new SignInFailed({ reason: "Invalid sign-in code" })
        }
        // Words and Return together read as a paste, and the Return is lost.
        proc.write(code.trim())
        yield* Effect.sleep("500 millis")
        proc.write(WINDOWS ? "\r\n" : "\r")
        yield* until(() => done, 30_000)
        if (!done) {
          yield* cancel
          return yield* new SignInFailed({ reason: "Code not taken" })
        }
        const status = yield* Effect.promise(async () => await exited)
        if (status !== 0) {
          return yield* new SignInFailed({ reason: "Code not taken" })
        }
        return status
      })
    return { ...shownPage, finish, cancel, exited } satisfies SignIn
  })

// Runs `provider`'s CLI with `args` on the login in `home`: what it said, and how it exited.
const run = (
  provider: LoginProvider,
  home: string | null,
  command: string,
  args: readonly string[],
) =>
  Effect.promise(async () => {
    const cli = cliOf(provider)
    const proc = Bun.spawn([command, ...args], {
      cwd: home ?? homedir(),
      env: env(cli, home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    })
    const timer = setTimeout(() => {
      proc.kill("SIGKILL")
    }, 15_000)
    const [said, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
    clearTimeout(timer)
    return { said, code }
  })

/** Whether the login in `home` is signed in, as its CLI says. */
export const signedIn = (provider: LoginProvider, home: string, command: string) =>
  Effect.map(run(provider, home, command, cliOf(provider).status), ({ said, code }) =>
    cliOf(provider).signedIn(said, code),
  )

/**
 * Whether the CLI's own login, in the home it uses by itself, is signed in, as the status it
 * prints as JSON says: null when it printed none (it failed to run, or says it another way), so
 * a login is never judged out on that.
 */
export const ownSignedIn = (provider: LoginProvider, command: string) =>
  Effect.map(run(provider, null, command, cliOf(provider).status), ({ said, code }) =>
    json(said)._tag === "None" ? null : cliOf(provider).signedIn(said, code),
  )

/** The email the login in `home` reports in its status, signed in; "" when it says none. */
export const statusEmail = (provider: LoginProvider, home: string, command: string) =>
  Effect.map(run(provider, home, command, cliOf(provider).status), ({ said, code }) => {
    const status = json(said)
    return cliOf(provider).signedIn(said, code) && status._tag === "Some"
      ? (status.value.email ?? "").toLowerCase()
      : ""
  })

/** Signs the login in `home` out, so its credentials go with it. */
export const signOut = (provider: LoginProvider, home: string, command: string) =>
  Effect.asVoid(run(provider, home, command, cliOf(provider).signOut))
