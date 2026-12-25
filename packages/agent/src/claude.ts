// One Claude Code process in stream-json mode: what it's launched with, and what it says.
import { Effect, Option, Stream } from "effect"

import { builtIns } from "./built-ins.ts"
import type { Permissions } from "./events.ts"
import { guarded } from "./hosts.ts"
import type { Host, Proc } from "./hosts.ts"

export interface Launch {
  readonly host: Host
  readonly cwd: string
  readonly session: string
  /** Resume `session` from its file; otherwise start a new session with that id. */
  readonly resume: boolean
  readonly model: string
  readonly effort: string
  readonly system: string
  readonly permissions: Permissions
  /** MCP servers by name: delegation, when the thread may delegate, and the apps' tools. */
  readonly mcp: Readonly<Record<string, { readonly url: string; readonly token?: string }>>
  /** Claude Code settings JSON, for hooks. */
  readonly settings?: string
  /** Says what the user might say next after each turn: a `prompt_suggestion` message. */
  readonly suggest?: boolean
}

/** The fields of Claude Code's stream-json messages that the runner reads. */
export interface CliMessage {
  readonly childStep?: {
    caller?: string
    child: string
    title: string
    action: string
    status: "running" | "done" | "failed" | "interrupted"
    result: string
  }
  readonly type: string
  readonly subtype?: string
  readonly session_id?: string
  readonly parent_tool_use_id?: string | null
  readonly uuid?: string
  readonly event?: {
    readonly type: string
    readonly delta?: { readonly type: string; readonly text?: string }
  }
  readonly message?: {
    readonly content: string | readonly CliBlock[]
    readonly usage?: CliUsage
    /** The model that wrote it, as the API resolved it. */
    readonly model?: string
  }
  /** The session's model as resolved, on `system` `init`. */
  readonly model?: string
  /** Claude's currently running background commands and agents. */
  readonly tasks?: readonly unknown[]
  readonly command_uuid?: string
  readonly state?: string
  readonly rate_limit_info?: {
    readonly status: string
    readonly resetsAt?: number
    readonly isUsingOverage?: boolean
    /** Every window by name; `utilization` is 0 to 1, `resetsAt` in seconds. */
    readonly unifiedWindows?: Readonly<
      Record<string, { readonly utilization?: number; readonly resetsAt?: number }>
    >
  }
  readonly response?: { readonly request_id: string }
  /** A `prompt_suggestion`'s text. */
  readonly suggestion?: string
  // result
  readonly is_error?: boolean
  readonly result?: string
  readonly errors?: readonly string[]
  readonly terminal_reason?: string
  readonly modelUsage?: Readonly<Record<string, CliModelUsage>>
  readonly model_usage_since_last_result?: Readonly<Record<string, CliModelUsage>>
}

export interface CliBlock {
  readonly type: string
  readonly text?: string
  readonly id?: string
  readonly name?: string
  readonly input?: unknown
  readonly tool_use_id?: string
  readonly content?: string | readonly { readonly type: string; readonly text?: string }[]
  readonly is_error?: boolean
}

export interface CliUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
}

export interface CliModelUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadInputTokens: number
  readonly cacheCreationInputTokens: number
  readonly costUSD: number
}

// The parent's Claude Code wiring, and anything that would bill an API key instead of the
// subscription, must not reach the child.
export const DROP =
  /^(?:CLAUDECODE|CLAUDE_CODE_|CLAUDE_AGENT_SDK|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CONFIG_DIR|AI_AGENT|ANTHROPIC_|AI_GATEWAY_|VERCEL_OIDC)/u

const env = (host: Host, token: boolean) => {
  const out = guarded(host.machine, DROP)
  // Nobody watches the turn: its "the user hasn't heard from you" nudge reads as the user asking.
  out.CLAUDE_CODE_SILENT_TURN_REMINDER = "0"
  if (host.configDir !== undefined) {
    out.CLAUDE_CONFIG_DIR = host.configDir
  }
  if (token) {
    // Read once from fd 3, as Switchboard did: never in an environment or on a command line.
    out.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR = "3"
  }
  return out
}

/**
 * Whether Claude Code on the host's machine finds its login there now, as `claude auth status`
 * says, run as its turns run: null when it printed no status, or the host's turns get their token
 * handed to them (there's no login of the CLI's own to find).
 */
export const loginFound = (host: Host) =>
  host.token === undefined
    ? Effect.gen(function* asking() {
        const proc = yield* host.machine.spawn(["claude", "auth", "status", "--json"], {
          cwd: host.machine.home,
          env: env(host, false),
        })
        proc.end()
        const said = yield* Effect.promise(async () => await new Response(proc.stdout).text()).pipe(
          Effect.timeout("30 seconds"),
          Effect.ensuring(
            Effect.sync(() => {
              proc.kill()
            }),
          ),
        )
        try {
          const status: unknown = JSON.parse(said)
          return typeof status === "object" && status !== null && "loggedIn" in status
            ? status.loggedIn === true
            : null
        } catch {
          return null
        }
      }).pipe(Effect.orElseSucceed(() => null))
    : Effect.succeed(null)

/**
 * Whether Claude Code starts on the host's machine, as its turns start it (`claude --version`):
 * null when it didn't answer in time, which says nothing. Dec 7: the program was deleted from a
 * machine, and every turn placed there failed before saying a word.
 */
export const programStarts = (host: Host) =>
  Effect.gen(function* starting() {
    const proc = yield* host.machine.spawn(["claude", "--version"], {
      cwd: host.machine.home,
      env: env(host, false),
    })
    proc.end()
    const code = yield* Effect.promise(async () => await proc.exited).pipe(
      Effect.timeoutOption("30 seconds"),
      Effect.ensuring(
        Effect.sync(() => {
          proc.kill()
        }),
      ),
    )
    return Option.isSome(code) ? code.value === 0 : null
  }).pipe(Effect.catchCause(() => Effect.succeed(false)))

const args = (l: Launch) => {
  const out = [
    "claude",
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model",
    l.model,
    "--effort",
    l.effort,
    "--setting-sources",
    "",
    "--strict-mcp-config",
    "--tools",
    builtIns(l.permissions).join(","),
    "--permission-mode",
    l.permissions.mode,
    "--permission-prompts",
    "none",
    "--system-prompt",
    l.system,
    l.resume ? "--resume" : "--session-id",
    l.session,
    ...(l.settings === undefined ? [] : ["--settings", l.settings]),
    ...(l.suggest === true ? ["--prompt-suggestions"] : []),
  ]
  const servers = Object.entries(l.mcp)
  if (servers.length > 0) {
    const mcpServers = Object.fromEntries(
      servers.map(([name, m]) => [
        name,
        {
          type: "http",
          url: m.url,
          timeout: CALL_MS,
          ...(m.token === undefined ? {} : { headers: { Authorization: `Bearer ${m.token}` } }),
        },
      ]),
    )
    out.push(
      "--mcp-config",
      JSON.stringify({ mcpServers }),
      "--allowedTools",
      servers.map(([name]) => `mcp__${name}`).join(","),
    )
  }
  return out
}

/**
 * How long one MCP call may run, as the gateway lets it (gateway.ts `CALL_SILENCE_MS`). Claude
 * Code's own default cuts an HTTP server's call at 60 s, whatever the tool: autonomy_wait,
 * browser_act and slicing all failed there (Nov 2026, 64% of waits). Silence past 5 min still ends
 * a call (its idle limit), so a tool that waits answers before then.
 */
const CALL_MS = 10 * 60_000

const parseLine: (line: string) => CliMessage = JSON.parse

export interface Claude {
  readonly proc: Proc
  readonly messages: Stream.Stream<CliMessage>
  readonly send: (message: object) => Effect.Effect<void>
  /** When its token lapses, for one that does. */
  readonly until?: number
}

export const spawn = (l: Launch) =>
  Effect.gen(function* spawning() {
    const credential = l.host.token ? yield* l.host.token : null
    const proc = yield* l.host.machine.spawn(args(l), {
      cwd: l.cwd,
      env: env(l.host, credential !== null),
      ...(credential !== null && { secret: credential.secret }),
    })
    return {
      ...claudeOf(proc),
      ...(credential !== null && Number.isFinite(credential.until) && { until: credential.until }),
    }
  })

const claudeOf = (proc: Proc): Claude => ({
  proc,
  messages: Stream.fromReadableStream({ evaluate: () => proc.stdout, onError: () => null }).pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((line) => line.trim() !== ""),
    Stream.map(parseLine),
    Stream.ignore,
  ),
  send: (message) =>
    Effect.sync(() => {
      try {
        proc.write(`${JSON.stringify(message)}\n`)
      } catch {
        // It exited; the reader ends the turn.
      }
    }),
})

/** A user message. "next" joins between tool calls; "now" ends the turn's current step. */
export const userMessage = (
  text: string,
  uuid: string,
  priority?: "now" | "next",
  images: readonly { readonly type: string; readonly data: string }[] = [],
) => ({
  type: "user",
  message: {
    role: "user",
    content:
      images.length === 0
        ? text
        : [
            ...images.map((i) => ({
              type: "image",
              source: { type: "base64", media_type: i.type, data: i.data },
            })),
            { type: "text", text },
          ],
  },
  parent_tool_use_id: null,
  uuid,
  ...(priority ? { priority } : {}),
})

export const interruptRequest = (id: string) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "interrupt" },
})

/** Asks for its MCP servers' state, which it answers at once, in the middle of a tool call too. */
export const statusRequest = (id: string) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "mcp_status" },
})

/** Effort for the next message on, without a restart; it's sent in the conversation, so the cache holds. */
export const effortRequest = (id: string, effort: string) => ({
  type: "control_request",
  request_id: id,
  request: { subtype: "apply_flag_settings", settings: { effortLevel: effort } },
})

export const blockText = (content: CliBlock["content"]) =>
  typeof content === "string"
    ? content
    : (content ?? []).map((c) => c.text ?? `[${c.type}]`).join("\n")
