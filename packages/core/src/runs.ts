// GitHub Actions runs, as they end. GitHub posts each to the core's own webhook address (inbound.ts;
// scripts/ship.sh gives the deploy's repository the hook), and it's recorded (run.ended): what waits
// on a hosted build (the desktop app's lane, a task's expectation) hears its end and never polls.
import { Brain, defineEvent, defineRead, EventId } from "@switch/brain"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

import { CoreConfig } from "./config.ts"
import { hookToken } from "./credentials.ts"

/** The core's own webhook address, where an extension's name would be: no extension's can be this. */
export const CORE_HOOK = "_core"

/** How long a wait is held: a post can be lost (the core swapped as it came), so it's asked again. */
const HOLD_MS = 10 * 60_000
/** A run that ended this long before the asking counts: between the asker's look and its ask. */
const JUST_MS = 60_000

export const RunEnded = defineEvent(
  "run.ended",
  1,
  Schema.Struct({
    /** owner/repo. */
    repo: Schema.String,
    run: Schema.Number,
    workflow: Schema.String,
    title: Schema.String,
    sha: Schema.String,
    /** GitHub's word: success, failure, cancelled, timed_out. */
    conclusion: Schema.String,
  }),
)

export const runsConfig = { events: [RunEnded], projections: [], commands: [] }

const decodePosted = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      action: Schema.Literal("completed"),
      repository: Schema.Struct({ full_name: Schema.String }),
      workflow_run: Schema.Struct({
        id: Schema.Number,
        run_attempt: Schema.Number,
        name: Schema.String,
        display_title: Schema.String,
        head_sha: Schema.String,
        conclusion: Schema.String,
      }),
    }),
  ),
)

/** A post to the core's address: a run's end recorded, anything else GitHub says let go. */
export const heardRun = (body: string) =>
  Effect.gen(function* hearing() {
    const posted = decodePosted(body)
    if (Option.isNone(posted)) {
      return
    }
    const { repository, workflow_run: run } = posted.value
    const brain = yield* Brain
    yield* brain.ingest([
      {
        id: EventId.make(`run-ended:${String(run.id)}:${String(run.run_attempt)}`),
        type: RunEnded.type,
        source: "core",
        payload: {
          repo: repository.full_name,
          run: run.id,
          workflow: run.name,
          title: run.display_title,
          sha: run.head_sha,
          conclusion: run.conclusion,
        },
      },
    ])
  })

const justRead = defineRead(
  "core/runs/just",
  (db, before: number) =>
    db
      .query<{ seq: number }, [number]>(
        "SELECT seq FROM events WHERE time < ? ORDER BY time DESC LIMIT 1",
      )
      .get(before)?.seq ?? 0,
)

/** What run `id` came to, once it ends; none when it hasn't within `hold` ms. */
export const runEnd = (id: number, hold = HOLD_MS) =>
  Effect.gen(function* waiting() {
    const brain = yield* Brain
    const from = yield* brain.read(justRead, Date.now() - JUST_MS)
    return yield* brain.changes(from).pipe(
      Stream.filter((e) => e.type === RunEnded.type),
      Stream.map((e) => RunEnded.decode(e.payload)),
      Stream.filter((e) => e.run === id),
      Stream.runHead,
      Effect.timeoutOption(hold),
      Effect.map(Option.flatten),
    )
  })

/**
 * - GET /runs/ended?run=<id>: held until GitHub says the run ended, then how; empty when it hasn't.
 *   What waits on a hosted build asks it (scripts/hosted-app.sh), on any machine.
 * - GET /runs/hook: the address GitHub posts to, for the deploy (scripts/ship.sh); empty when the core
 *   has none (config's hooks.url).
 */
export const runsRoute = Layer.mergeAll(
  HttpRouter.add("GET", "/runs/ended", (request) =>
    Effect.gen(function* asking() {
      const id = Number(new URL(request.url, "http://core").searchParams.get("run") ?? "")
      if (!Number.isSafeInteger(id) || id <= 0) {
        return HttpServerResponse.text("Bad run", { status: 400 })
      }
      const end = yield* runEnd(id)
      return HttpServerResponse.text(
        Option.match(end, { onNone: () => "", onSome: (e) => e.conclusion }),
      )
    }),
  ),
  HttpRouter.add(
    "GET",
    "/runs/hook",
    Effect.gen(function* saying() {
      const { dir, hooksUrl } = yield* CoreConfig
      return HttpServerResponse.text(
        hooksUrl === null ? "" : `${hooksUrl}/in/${CORE_HOOK}/${hookToken(dir, CORE_HOOK)}`,
      )
    }),
  ),
)
