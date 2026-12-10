// Errors: every part of Switch that fails says so in one shape, so a failure is a record the agent
// queries rather than a line on the screen it happened on. The user, Dec 8: he kept finding breakage
// before the agent did (the Chrome extension's Errors page, ⌘C not copying, the iPhone app not
// loading for days, keychain prompts on the mini), since most parts failed silently; "failures must
// leave queryable records (a DB table, not scroll logs), with personal data and keys stripped".
// - One shape (`error.reported`): the surface, its machine and version, the message, a trimmed
//   stack, and how many times it happened since the last report. Clients' own reports
//   (`client.crashed`), scripts that failed and extensions that went down by themselves fold into
//   the same table (core errors.ts), each kept once by its fingerprint with a count.
// - What a process reports goes through `reportError`: counted here, the first of each kind sent at
//   once and repeats once a minute, never one record per occurrence. Whoever runs the process
//   (the core, a host) says where they go (`sendErrorsTo`).
// - Personal data and keys are stripped before anything leaves: home folders, emails, phone
//   numbers, query strings and known secret shapes (redact.ts).
import { createHash } from "node:crypto"
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs"
import { Schema } from "effect"

import type { Incoming } from "./brain.ts"
import { defineEvent } from "./defs.ts"
import { EventId } from "./ids.ts"
import { redact } from "./redact.ts"

export const ERROR_KINDS = ["crash", "error", "hang"] as const
export type ErrorKind = (typeof ERROR_KINDS)[number]

export const ErrorReported = defineEvent(
  "error.reported",
  1,
  Schema.Struct({
    /** What failed: `core`, `host`, `deploy`, `desktop`, `iphone`, `extension:<name>`, `chrome:<name>`, `script:<name>`. */
    surface: Schema.String,
    machine: Schema.String,
    version: Schema.String,
    kind: Schema.Literals(ERROR_KINDS),
    message: Schema.String,
    stack: Schema.String,
    /** How many times since the last report of it. */
    count: Schema.Number,
    /** When the first of them happened, in ms. */
    at: Schema.Number,
    /** A deliberate one, proving the path. */
    test: Schema.optionalKey(Schema.Boolean),
  }),
)
export type ErrorReport = typeof ErrorReported.payload.Type

const MESSAGE_MAX = 500
const LINE_MAX = 240
const STACK_LINES = 14
const STACK_MAX = 2400

/** Personal data and keys out of a text: secrets by shape, then home folders, emails, numbers. */
export const scrub = (text: string) =>
  redact(text)
    .replaceAll(/\/(?:Users|home)\/[^/\s:'")]+/gu, "~")
    .replaceAll(/C:\\Users\\[^\\\s:'")]+/giu, "~")
    .replaceAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu, "<email>")
    .replaceAll(/(?<![\w.])\+?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?!\d)/gu, "<phone>")
    .replaceAll(/(?<url>https?:\/\/[^\s?#'")]+)\?[^\s#'")]*/gu, "$<url>?…")
    .replaceAll(/(?<name>[?&](?:token|key|secret|code|auth|sig)[^=]*=)[^&\s'")]+/giu, "$<name>…")

const clipLine = (line: string) =>
  line.length > LINE_MAX ? `${line.slice(0, LINE_MAX - 1)}…` : line

/** A message as kept: scrubbed, on one line, clipped. */
export const trimMessage = (message: string) => {
  const one = scrub(message).replaceAll(/\s+/gu, " ").trim()
  return one.length > MESSAGE_MAX ? `${one.slice(0, MESSAGE_MAX - 1)}…` : one
}

/** A stack as kept: scrubbed, its first lines, each clipped, blank ones out. */
export const trimStack = (stack: string) => {
  const lines = scrub(stack)
    .split("\n")
    .map((l) => clipLine(l.trimEnd()))
    .filter((l) => l.trim() !== "")
    .slice(0, STACK_LINES)
  const out = lines.join("\n")
  return out.length > STACK_MAX ? `${out.slice(0, STACK_MAX - 1)}…` : out
}

/** What varies between the same error's times (numbers, ids, quoted values) out, for its fingerprint. */
const shapeOf = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27,}/gu, "#")
    .replaceAll(/\b[0-9a-f]{12,}\b/gu, "#")
    .replaceAll(/\d+(?:\.\d+)?/gu, "#")
    .replaceAll(/"[^"]{0,80}"|'[^']{0,80}'|“[^”]{0,80}”/gu, "…")
    .replaceAll(/\s+/gu, " ")
    .trim()

/** The first line of a stack that says where (a frame), not the message again. */
const topFrame = (stack: string) =>
  stack
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("at ") || /\.(?:ts|js|rs|swift|mjs):\d/u.test(l)) ?? ""

/** One error's fingerprint: its surface, kind, message's shape and first frame. */
export const errorKey = (e: Pick<ErrorReport, "surface" | "kind" | "message" | "stack">) =>
  createHash("sha256")
    .update(
      [e.surface, e.kind, shapeOf(e.message), shapeOf(topFrame(e.stack)).replaceAll(":#", "")].join(
        "\n",
      ),
    )
    .digest("hex")
    .slice(0, 16)

export interface ErrorInput {
  readonly surface: string
  readonly kind?: ErrorKind
  readonly message: string
  readonly stack?: string
  readonly test?: boolean
  /** Its own machine and version, when it isn't this process's. */
  readonly machine?: string
  readonly version?: string
  /** How many times it stands for. */
  readonly count?: number
}

/** A report made from an input, with this process's machine and version unless it names its own. */
export const errorReport = (
  r: ErrorInput,
  own: { readonly machine: string; readonly version: string },
  at = Date.now(),
): ErrorReport => ({
  surface: r.surface,
  machine: r.machine ?? own.machine,
  version: r.version ?? own.version,
  kind: r.kind ?? "error",
  message: trimMessage(r.message),
  stack: trimStack(r.stack ?? ""),
  count: Math.max(1, Math.round(r.count ?? 1)),
  at,
  ...(r.test === true && { test: true }),
})

/** A log's last lines (of its last 8 KB), when it's there: what led up to a crash. */
export const lastLines = (file: string, lines = 14) => {
  try {
    if (!existsSync(file)) {
      return ""
    }
    const { size } = statSync(file)
    const n = Math.min(size, 8192)
    const buf = Buffer.alloc(n)
    const fd = openSync(file, "r")
    readSync(fd, buf, 0, n, size - n)
    closeSync(fd)
    return buf.toString("utf-8").split("\n").slice(-lines).join("\n")
  } catch {
    return ""
  }
}

/** What an error is, as text: an Error's message and stack, else its string. */
export const describeError = (e: unknown): { message: string; stack: string } => {
  if (e instanceof Error) {
    const stack = e.stack ?? ""
    return { message: `${e.name}: ${e.message}`, stack: stack.split("\n").slice(1).join("\n") }
  }
  return { message: typeof e === "string" ? e : (JSON.stringify(e) ?? String(e)), stack: "" }
}

/** Reports as the brain takes them: one record each, by an id of its own. */
export const reportEvents = (reports: readonly ErrorReport[], source: string): Incoming[] =>
  reports.map((r) => ({
    id: EventId.make(`error:${errorKey(r)}:${String(r.at)}:${crypto.randomUUID()}`),
    type: ErrorReported.type,
    source,
    payload: r,
  }))

/** How often repeats go, and how soon the first of a kind does. */
const REPEAT_MS = 60_000
const FIRST_MS = 2000
/** Kinds counted at once in one process: past this, the rest wait for the next round. */
const KINDS_MAX = 200
/** Reports waiting for a sink before the oldest go. */
const WAITING_MAX = 500

interface Counted {
  report: ErrorReport
  /** Times since it was last sent. */
  count: number
  /** Whether it named its own machine and version, or takes this process's as it's sent. */
  named: { readonly machine: boolean; readonly version: boolean }
}

type Sink = (reports: readonly ErrorReport[]) => Promise<boolean> | boolean

const counted = new Map<string, Counted>()
/** Kinds sent from this process, with when: a repeat waits REPEAT_MS. */
const sentAt = new Map<string, number>()
let sink: Sink | null = null
let own = { machine: "", version: "" }
let timer: ReturnType<typeof setTimeout> | null = null
let sending = false

const flush = async () => {
  timer = null
  if (sink === null || sending) {
    return
  }
  const now = Date.now()
  const due = [...counted.entries()].filter(
    ([key]) => now - (sentAt.get(key) ?? 0) >= REPEAT_MS || !sentAt.has(key),
  )
  if (due.length === 0) {
    schedule()
    return
  }
  // This process's machine and version as they stand when it's sent: one counted before the
  // process said them (`sendErrorsTo`, a failure at its start) would otherwise go without, and an
  // error with no release is never seen as fixed by a later one.
  const batch = due.map(([, c]) => ({
    ...c.report,
    ...(!c.named.machine && { machine: own.machine }),
    ...(!c.named.version && { version: own.version }),
    count: c.count,
  }))
  sending = true
  const ok = await Promise.resolve(sink(batch)).catch(() => false)
  sending = false
  if (ok) {
    for (const [key] of due) {
      counted.delete(key)
      sentAt.set(key, now)
    }
  }
  schedule()
}

const schedule = () => {
  if (timer !== null || counted.size === 0) {
    return
  }
  const now = Date.now()
  const soonest = Math.min(
    ...[...counted.keys()].map((key) => {
      const last = sentAt.get(key)
      return last === undefined ? FIRST_MS : Math.max(FIRST_MS, last + REPEAT_MS - now)
    }),
  )
  timer = setTimeout(() => {
    void flush()
  }, soonest)
  timer.unref?.()
}

/**
 * Counts one, to go to wherever this process sends them: the first of its kind within seconds,
 * repeats once a minute with their count. Never throws.
 */
export const reportError = (r: ErrorInput) => {
  try {
    const report = errorReport(r, own)
    const key = errorKey(report)
    const was = counted.get(key)
    if (was) {
      was.count += report.count
    } else if (counted.size < KINDS_MAX) {
      counted.set(key, {
        report,
        count: report.count,
        named: { machine: r.machine !== undefined, version: r.version !== undefined },
      })
    }
    if (counted.size > WAITING_MAX) {
      const oldest = counted.keys().next().value
      if (oldest !== undefined) {
        counted.delete(oldest)
      }
    }
    schedule()
  } catch {
    // An error report is never why something else fails.
  }
}

/** Where this process's reports go, with its machine and version: the brain, or a host's link. */
export const sendErrorsTo = (
  to: Sink,
  self: { readonly machine: string; readonly version: string },
) => {
  sink = to
  own = self
  schedule()
}

/** A pass of what waits, now: before a process exits. */
export const flushErrors = async () => {
  if (timer !== null) {
    clearTimeout(timer)
    timer = null
  }
  sentAt.clear()
  await flush()
}
