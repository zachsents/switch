// Errors as records (brain errors.ts has the shape and why): one table, a row per error by its
// fingerprint, with its surface, machine, version, message, trimmed stack, count and when it was
// first and last seen. What feeds it:
// - `error.reported`: the core's own failures (what it logs as an error, or a warning that carries a
//   failure), each host's (its process, and an extension that went down by itself, with the end of
//   its log), the gateway's (a tool's calls failing again and again), a deploy's (`switch error`),
//   an extension's own report (its `<name>.error` or `<name>.<part>_error` event, as the browser's
//   Chrome half's `browser.extension_error`, kept as `chrome:<the Chrome extension's name>`);
// - `client.crashed`: the desktop and iPhone apps' crashes, hangs and errors, failed actions too;
// - `script.ended` with a code other than 0 or 75 (deferred): a script a task left running that failed,
//   unless its work heard it (scripts.ts `heard`): then it's that work's, and no one else's.
// errors-watch.ts raises the new and the spiking to the agent, and what went silent.
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { Database } from "bun:sqlite"
import {
  Brain,
  errorKey,
  ErrorReported,
  lastLines,
  reportEvents,
  on,
  reportError,
  sendErrorsTo,
  trimMessage,
  trimStack,
} from "@switch/brain"
import type { ErrorInput, ErrorKind, ErrorReport, Projection } from "@switch/brain"
import { Cause, Context, Effect, Layer, Logger, Option, References, Schema, Tracer } from "effect"
import type { Fiber } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

import { CoreConfig } from "./config.ts"
import { RELEASE } from "./release.ts"
import { ClientCrashed } from "./reports.ts"
import { DEFERRED, ScriptEnded } from "./scripts.ts"
import { web } from "./web.ts"

const HOUR = 3_600_000

export interface ErrorRow {
  readonly key: string
  readonly surface: string
  readonly machine: string
  readonly version: string
  readonly kind: ErrorKind
  readonly message: string
  readonly stack: string
  readonly count: number
  readonly first_at: number
  readonly last_at: number
  readonly first_seq: number
  readonly last_seq: number
  /** 1 when its latest time was a deliberate one, proving the path. */
  readonly test: number
}

/** One time (or several, counted) of an error, into its row and its hour. */
const keep = (db: Database, r: ErrorReport, seq: number, time: number) => {
  const key = errorKey(r)
  const at = Math.min(r.at, time)
  db.query(
    `INSERT INTO errors (key, surface, machine, version, kind, message, stack, count, first_at,
       last_at, first_seq, last_seq, test)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET machine = excluded.machine, version = excluded.version,
       message = excluded.message, stack = CASE WHEN excluded.stack = '' THEN errors.stack ELSE excluded.stack END,
       count = errors.count + excluded.count, last_at = excluded.last_at, last_seq = excluded.last_seq,
       test = excluded.test`,
  ).run(
    key,
    r.surface,
    r.machine,
    r.version,
    r.kind,
    r.message,
    r.stack,
    r.count,
    at,
    time,
    seq,
    seq,
    r.test === true ? 1 : 0,
  )
  // A count that waited for a link spans from its first time to now: spread over those hours, so
  // a day's worth arriving at once is no spike.
  const hourly = db.query(
    `INSERT INTO error_hours (key, hour, n) VALUES (?, ?, ?)
     ON CONFLICT (key, hour) DO UPDATE SET n = n + excluded.n`,
  )
  const first = Math.floor(at / HOUR)
  const hours = Math.floor(time / HOUR) - first + 1
  const upTo = (i: number) => Math.floor((r.count * i) / hours)
  for (let i = 0; i < hours; i += 1) {
    const n = upTo(i + 1) - upTo(i)
    if (n > 0) {
      hourly.run(key, first + i, n)
    }
  }
}

const clientStack = (p: typeof ClientCrashed.payload.Type) => {
  if (p.frames !== undefined && p.frames.length > 0) {
    return p.frames.map((f) => `${f.binaryName} +${String(f.offset)}`).join("\n")
  }
  return p.report ?? ""
}

/** A failed script's tail: its last lines, the end of its output. */
const tailOf = (data: unknown) => {
  const tail =
    typeof data === "object" && data !== null && "tail" in data && typeof data.tail === "string"
      ? data.tail
      : ""
  return tail.split("\n").slice(-14).join("\n")
}

const codeOf = (data: unknown) =>
  typeof data === "object" && data !== null && "code" in data && typeof data.code === "number"
    ? data.code
    : null

/** A script's exit code when it failed; null when it ended well or deferred (`DEFERRED`). */
export const failedCode = (data: unknown) => {
  const code = codeOf(data)
  return code === null || code === 0 || code === DEFERRED ? null : code
}

export const errors: Projection = {
  name: "errors",
  version: 1,
  tables: ["errors", "error_hours"],
  create: `
    CREATE TABLE errors (key TEXT PRIMARY KEY, surface TEXT NOT NULL, machine TEXT NOT NULL,
      version TEXT NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, stack TEXT NOT NULL,
      count INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
      first_seq INTEGER NOT NULL, last_seq INTEGER NOT NULL, test INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX errors_last ON errors (last_seq);
    CREATE TABLE error_hours (key TEXT NOT NULL, hour INTEGER NOT NULL, n INTEGER NOT NULL,
      PRIMARY KEY (key, hour));`,
  on: [
    on(ErrorReported, (db, p, e) => {
      keep(db, p, e.seq, e.time)
    }),
    on(ClientCrashed, (db, p, e) => {
      keep(
        db,
        {
          surface: p.client,
          machine: p.device,
          version: p.build,
          kind: p.kind,
          message: trimMessage(p.summary),
          stack: trimStack(clientStack(p)),
          count: 1,
          at: p.at,
          ...(p.summary.startsWith("Test error") && { test: true }),
        },
        e.seq,
        e.time,
      )
    }),
    on(ScriptEnded, (db, p, e) => {
      const code = failedCode(p.data)
      if (code === null || p.heard === true) {
        return
      }
      const tail = tailOf(p.data)
      const machine =
        db
          .query<{ machine: string }, [string, string]>(
            "SELECT machine FROM scripts WHERE name = ? AND space = ?",
          )
          .get(p.script, p.space)?.machine ?? ""
      keep(
        db,
        {
          surface: `script:${p.script}`,
          machine,
          version: "",
          kind: "error",
          message: `Exited ${String(code)}${tail.trim() === "" ? " and printed nothing" : ""}`,
          stack: trimStack(tail),
          count: 1,
          at: e.time,
        },
        e.seq,
        e.time,
      )
    }),
  ],
  snapshot: () => null,
  sources: [
    {
      name: "errors",
      description:
        "Every failure Switch's parts report, one row per error by its fingerprint: key, surface (core, host, deploy, desktop, iphone, extension:<name>, chrome:<name>, script:<name>), machine, version, kind (crash, error, hang), message, stack, count, first_at, last_at, seen (first or repeat), test.",
      select: `SELECT key, surface, machine, version, kind, message, stack, count, first_at, last_at,
          CASE WHEN first_seq = last_seq THEN 'first' ELSE 'repeat' END AS seen, test, last_seq FROM errors`,
      columns: [
        "key",
        "surface",
        "machine",
        "version",
        "kind",
        "message",
        "stack",
        "count",
        "first_at",
        "last_at",
        "seen",
        "test",
        "last_seq",
      ],
      time: "last_at",
      order: "last_seq",
      depends: ["error.", "client.crashed", "script.ended"],
    },
  ],
}

export const errorsConfig = { events: [ErrorReported], projections: [errors], commands: [] }

const FAILED = /fail|couldn'?t|can'?t|cannot|error|timed out|refused|denied|exited/iu

/**
 * A warning's own words, its names out: an id or a path (`fix-read-errors-6801d6`,
 * `/var/log/errors`) says nothing failed, though it holds a failure's word.
 */
const ownWords = (text: string) => text.replaceAll(/\S*\w[-/]\w\S*/gu, " ")

/** Whether a warning's words say something failed. */
export const saysFailed = (text: string) => FAILED.test(ownWords(text))

/**
 * In a failure's words, that it was handled and counted where it happened (a fallback's tally),
 * which reports it itself once it repeats: a warning carrying it isn't an error of its own.
 */
export const COUNTED = "(counted, not an error)"

/** An error's chain: it, then what it wraps (`cause`: an Effect UnknownError's thrown value), in. */
const chainOf = (e: unknown): unknown[] => {
  const chain: unknown[] = []
  let at: unknown = e
  while (at !== undefined && at !== null && chain.length < 8 && !chain.includes(at)) {
    chain.push(at)
    at = typeof at === "object" && "cause" in at ? at.cause : undefined
  }
  return chain
}

const nameOf = (e: unknown) => {
  if (e instanceof Error) {
    const code = "code" in e ? e.code : undefined
    const coded = typeof code === "string" && !e.message.includes(code) ? ` (${code})` : ""
    return `${e.name}: ${e.message}${coded}`
  }
  return typeof e === "string" ? e : JSON.stringify(e)
}

/**
 * An error as a report says it: its own words and what it wraps, out to in ("UnknownError: An
 * error occurred in Effect.tryPromise <- SdkError: Connection closed (CONNECTION_CLOSED)"), and
 * the stack of the innermost that has one, where it was actually thrown.
 */
export const unwrap = (e: unknown): { readonly text: string; readonly stack: string } => {
  const chain = chainOf(e)
  const thrown = chain.toReversed().find((c) => c instanceof Error && c.stack !== undefined)
  const lines = thrown instanceof Error ? (thrown.stack ?? "").split("\n") : []
  const stack = lines.filter((l) => /^\s+at /u.test(l)).join("\n")
  return { text: chain.map(nameOf).join(" <- "), stack }
}

const partOf = (m: unknown) => (typeof m === "string" ? m : unwrap(m).text)

/** Where a log line was raised: its fiber's span and log spans, by name. */
const whereOf = (fiber: Fiber.Fiber<unknown, unknown>) => {
  const span = Context.getOption(fiber.context, Tracer.ParentSpan)
  const names = [
    ...(Option.isSome(span) && span.value._tag === "Span" ? [span.value.name] : []),
    ...fiber.getRef(References.CurrentLogSpans).map(([label]) => label),
  ]
  return names.length > 0 ? `in ${names.join(" > ")}` : ""
}

/** A cause's failures and defects, each unwrapped. */
const causeOf = (cause: Cause.Cause<unknown>) =>
  cause.reasons.flatMap((r) => {
    if (Cause.isFailReason(r)) {
      return [unwrap(r.error)]
    }
    return Cause.isDieReason(r) ? [unwrap(r.defect)] : []
  })

const textOf = (message: unknown) =>
  (Array.isArray(message) ? message : [message]).map(partOf).join(" ")

/**
 * What a process logs that's a failure, as an error report: an error always, a warning when it
 * carries a failure (a cause, or words that say one) and wasn't counted elsewhere (COUNTED). `surface` is the process's own. One
 * annotated `test` (`logTestError`) is a deliberate one.
 */
export const failureLogger = (surface: string) =>
  Logger.make(({ logLevel, message, cause, fiber }) => {
    if (logLevel !== "Error" && logLevel !== "Fatal" && logLevel !== "Warn") {
      return
    }
    const failed = Cause.hasFails(cause) || Cause.hasDies(cause)
    const text = textOf(message)
    if (logLevel === "Warn" && ((!failed && !saysFailed(text)) || text.includes(COUNTED))) {
      return
    }
    // What failed, unwrapped to what was thrown, and where: never a bare wrapper's words.
    const parts = Array.isArray(message) ? message : [message]
    const why = [
      ...parts.filter((m) => typeof m !== "string").map(unwrap),
      ...(failed ? causeOf(cause) : []),
    ]
    const said = textOf(parts.filter((m) => typeof m === "string"))
    const what = why.map((w) => w.text).filter((t) => t !== "" && !said.includes(t))
    const where = whereOf(fiber)
    const body = [said, what.join("; ")].filter((p) => p !== "").join(": ")
    reportError({
      surface,
      kind: logLevel === "Fatal" ? "crash" : "error",
      message: where === "" ? body : `${body} (${where})`,
      stack: why.map((w) => w.stack).find((st) => st !== "") ?? "",
      ...(fiber.getRef(References.CurrentLogAnnotations).test === true && { test: true }),
    })
  })

/** A deliberate error logged, proving a process's failure logger reaches the errors table. */
export const logTestError = (surface: string) =>
  Effect.tryPromise(async () => {
    await Promise.resolve()
    throw new Error(`Test error from the ${surface}'s logger`, {
      cause: new Error("the cause it wraps"),
    })
  }).pipe(
    Effect.catchCause((cause) => Effect.logError("Test failure", cause)),
    Effect.withSpan("logger test"),
    Effect.annotateLogs({ test: true }),
  )

/** Where a service writes what it logs (DEPLOY.md). */
const logOf = (name: string) =>
  process.platform === "darwin"
    ? path.join(homedir(), "Library", "Logs", "switch", name)
    : path.join(homedir(), ".local", "state", "switch", "logs", name)

/**
 * A mark that this process runs, gone when it stops: one left by a run before (a crash, the OOM
 * killer, a kill) is said once it's back, with its log's last lines. In a scope.
 */
export const markRunning = (dir: string, surface: "core" | "host", log: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const mark = path.join(dir, `${surface}.running`)
      if (existsSync(mark)) {
        reportError({
          surface,
          kind: "crash",
          message: `The ${surface} ended without stopping`,
          stack: lastLines(logOf(log)),
        })
      }
      writeFileSync(mark, String(process.pid))
      return mark
    }),
    (mark) =>
      Effect.sync(() => {
        rmSync(mark, { force: true })
      }),
  )

/** The core's own failures into the brain, and its process's uncaught ones too. */
export const errorsReporter = Layer.effectDiscard(
  Effect.gen(function* reporting() {
    const brain = yield* Brain
    const c = yield* CoreConfig
    if (c.canary) {
      return
    }
    sendErrorsTo(
      async (reports) =>
        await Effect.runPromise(
          brain.ingest(reportEvents(reports, "core")).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        ),
      { machine: c.machine, version: RELEASE ?? "dev" },
    )
    yield* markRunning(c.dir, "core", "core.log")
  }),
)

const Posted = Schema.Struct({
  surface: Schema.String,
  message: Schema.String,
  stack: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.Literals(["crash", "error", "hang"])),
  machine: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
  test: Schema.optionalKey(Schema.Boolean),
})
const decodePosted = Schema.decodeUnknownOption(Schema.fromJsonString(Posted))

/**
 * POST /errors: a failure from the core's own machine (a deploy's, `switch error`), as admin.
 * POST /errors/test-log: a deliberate one through the core's own logger.
 */
export const errorsRoute = Layer.unwrap(
  Effect.gen(function* routing() {
    const brain = yield* Brain
    const c = yield* CoreConfig
    const testLog = HttpRouter.add("POST", "/errors/test-log", () =>
      logTestError("core").pipe(Effect.as(HttpServerResponse.text("Logged"))),
    )
    const posted = HttpRouter.add(
      "POST",
      "/errors",
      web(async (request) => {
        const asked = decodePosted(await request.text())
        if (Option.isNone(asked) || asked.value.surface.trim() === "") {
          return Response.json({ error: "Give a surface and a message" }, { status: 400 })
        }
        const r: ErrorInput = asked.value
        const report = {
          surface: r.surface,
          machine: r.machine ?? c.machine,
          version: r.version ?? RELEASE ?? "dev",
          kind: r.kind ?? "error",
          message: trimMessage(r.message),
          stack: trimStack(r.stack ?? ""),
          count: 1,
          at: Date.now(),
          ...(r.test === true && { test: true }),
        } satisfies ErrorReport
        await Effect.runPromise(Effect.ignore(brain.ingest(reportEvents([report], "core"))))
        return Response.json({ key: errorKey(report) })
      }),
    )
    return Layer.mergeAll(posted, testLog)
  }),
)
