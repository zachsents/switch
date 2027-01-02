// The printers' events, each versioned: what changed on a printer, its jobs and their timelapses. A job's
// events carry its id (`<printer id>-<startedAt ms>`), and the problem in Bambu's words where there is one.
import { defineEvent } from "switch-ext-kit"
import { Schema } from "effect"

const who = { printer: Schema.String, name: Schema.String }
const job = { ...who, file: Schema.String, job: Schema.String }
const progress = {
  percent: Schema.Finite,
  layer: Schema.Finite,
  layers: Schema.Finite,
  /** When it'll be done, in ms. */
  endsAt: Schema.NullOr(Schema.Finite),
}
const phase = Schema.Literals([
  "printing",
  "preparing",
  "paused",
  "finished",
  "failed",
  "cancelled",
  "idle",
  "offline",
])

export const StateChanged = defineEvent(
  "printers.state_changed",
  1,
  Schema.Struct({ ...who, from: phase, to: phase }),
)
export const PrinterRenamed = defineEvent(
  "printers.renamed",
  1,
  Schema.Struct({ ...who, from: Schema.String }),
)
export const JobStarted = defineEvent(
  "printers.job_started",
  1,
  Schema.Struct({ ...job, ...progress }),
)
/** A running job's percent moved: what a Live Activity shows. */
export const JobProgress = defineEvent(
  "printers.job_progress",
  1,
  Schema.Struct({ ...job, ...progress, phase }),
)
export const JobFinished = defineEvent(
  "printers.job_finished",
  1,
  Schema.Struct({ ...job, minutes: Schema.NullOr(Schema.Finite) }),
)
export const JobFailed = defineEvent(
  "printers.job_failed",
  1,
  Schema.Struct({
    ...job,
    cancelled: Schema.Boolean,
    reason: Schema.optionalKey(Schema.String),
    percent: Schema.Finite,
  }),
)
/** Paused on a problem: not by a person (stages 16, 5 and 30). */
export const JobPaused = defineEvent(
  "printers.job_paused",
  1,
  Schema.Struct({
    ...job,
    reason: Schema.optionalKey(Schema.String),
    layer: Schema.Finite,
    layers: Schema.Finite,
  }),
)
/**
 * A start's pause before anything printed, recovered on its own: 0500809C (homing) stopped and the
 * plate sent again, 05008062 (plate marker) resumed with the check off. Once each per print.
 */
export const JobRecovered = defineEvent(
  "printers.job_recovered",
  1,
  Schema.Struct({
    ...who,
    file: Schema.String,
    code: Schema.String,
    action: Schema.Literals(["restarted", "resumed"]),
  }),
)
/**
 * A start that failed after print answered (a slow upload: the upload, the start command, or the job
 * never showing), or one whose pause before anything printed couldn't be recovered. `space` is the
 * caller's, if the core said.
 */
export const StartFailed = defineEvent(
  "printers.start_failed",
  1,
  Schema.Struct({
    ...who,
    file: Schema.String,
    reason: Schema.String,
    space: Schema.optionalKey(Schema.String),
  }),
)
/** Its printer gave no report for five minutes mid-job: power or Wi-Fi. */
export const JobLost = defineEvent(
  "printers.job_lost",
  1,
  Schema.Struct({ ...job, minutes: Schema.Finite, layer: Schema.Finite, layers: Schema.Finite }),
)
const recorded = { ...who, file: Schema.String, job: Schema.optionalKey(Schema.String) }
/** A print's timelapse, encoded: the video and its preview (the last frame, small), absolute paths. */
export const TimelapseSaved = defineEvent(
  "printers.timelapse_saved",
  1,
  Schema.Struct({ ...recorded, video: Schema.String, preview: Schema.optionalKey(Schema.String) }),
)
export const TimelapseFailed = defineEvent(
  "printers.timelapse_failed",
  1,
  Schema.Struct({ ...recorded, reason: Schema.String }),
)
export const FilamentRanOut = defineEvent(
  "printers.filament_ran_out",
  1,
  Schema.Struct({ ...job, layer: Schema.Finite }),
)
/** An error code (HMS or print error) appearing: once, and again only after it clears (CLEAR_MS unreported) and comes back. */
export const PrinterError = defineEvent(
  "printers.error",
  1,
  Schema.Struct({ ...who, code: Schema.String, text: Schema.optionalKey(Schema.String) }),
)
const probe = Schema.Struct({ ok: Schema.Boolean, detail: Schema.String })
const cutOff = {
  ...who,
  ip: Schema.String,
  port: Schema.Finite,
  /** The camera's latest failure. */
  error: Schema.String,
  /** When its streak of unreachable failures began, in ms. */
  since: Schema.Finite,
  forMs: Schema.Finite,
  failures: Schema.Finite,
}
/**
 * A diagnosis, once per episode: every new camera connection to a printer failing as unreachable (No
 * route to host and the like) for 2 minutes while its status connection stays up. `process` is the
 * extension's own (its parent, and the process macOS holds responsible for it); `probes` whether a new
 * TCP connection to the camera port gets through from the extension itself, from a process it spawns,
 * and from one launchd starts outside it; `log` the system log's last lines naming the extension's or
 * its responsible process's pid from the Local Network side (networkextension, nehelper, runningboard).
 */
export const CameraUnreachable = defineEvent(
  "printers.camera_unreachable",
  1,
  Schema.Struct({
    ...cutOff,
    process: Schema.Struct({
      pid: Schema.Finite,
      ppid: Schema.Finite,
      parent: Schema.NullOr(Schema.String),
      responsible: Schema.NullOr(Schema.Finite),
      responsibleAlive: Schema.NullOr(Schema.Boolean),
      responsibleCommand: Schema.NullOr(Schema.String),
    }),
    probes: Schema.Struct({ extension: probe, child: probe, outside: probe }),
    log: Schema.Array(Schema.String),
  }),
)
/** A printers.camera_unreachable episode over: `reason` why, `forMs` how long it lasted. */
export const CameraUnreachableEnded = defineEvent(
  "printers.camera_unreachable_ended",
  1,
  Schema.Struct({ ...cutOff, reason: Schema.String }),
)
const slotFacts = Schema.Struct({
  slot: Schema.String,
  type: Schema.optionalKey(Schema.String),
  color: Schema.optionalKey(Schema.String),
  brand: Schema.optionalKey(Schema.String),
})
export const SlotsChanged = defineEvent(
  "printers.slots_changed",
  1,
  Schema.Struct({ ...who, slots: Schema.Array(slotFacts) }),
)

/**
 * Whether the sense works: every 5 minutes from the ticker that steps the printers, and at once when
 * `failing` changes. `failing` is what's wrong with the sense now (a session refused for a reason
 * other than the printer being off or unreachable, work on a printer's reports that threw), or null;
 * a printer that's off or unreachable is its row's `off` and the summary's, never `failing`.
 */
export const Heartbeat = defineEvent(
  "printers.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:printers"),
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      printers: Schema.Array(
        Schema.Struct({
          ...who,
          state: Schema.Literals(["online", "connecting", "off", "down"]),
          problem: Schema.optionalKey(Schema.String),
          errors: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      ),
    }),
  }),
)

/**
 * A printer's heaters, each current and target °C, when a target moves, one gets there, or one moves
 * 5° or more (at most every 5 s): what its widget draws, state not news.
 */
export const Vitals = defineEvent(
  "printers.vitals",
  1,
  Schema.Struct({
    ...who,
    heaters: Schema.Array(
      Schema.Struct({
        key: Schema.Literals(["nozzle", "left", "right", "bed", "chamber"]),
        temp: Schema.Finite,
        target: Schema.Finite,
      }),
    ),
  }),
)

/**
 * The print watcher saw a failure on the camera that its judge was sure of and a second opinion confirmed, or that its judge was sure of twice running: what it saw and what it
 * did (skipped the object, paused the job, or only logged it when acting is off), with its card.
 */
export const WatchCaught = defineEvent(
  "printers.watch_caught",
  1,
  Schema.Struct({
    ...job,
    layer: Schema.Finite,
    kind: Schema.String,
    where: Schema.String,
    why: Schema.String,
    confidence: Schema.Finite,
    action: Schema.Literals(["skipped", "paused", "logged"]),
    object: Schema.optionalKey(Schema.String),
    item: Schema.optionalKey(Schema.String),
  }),
)

export const MILESTONES = [
  "started",
  "first_layer",
  "paused",
  "error",
  "stalled",
  "offline",
  "camera",
  "finished",
  "failed",
] as const
/**
 * A print's milestone (milestones.ts), for the work that watches it: started; first_layer, its first
 * layers down, with fresh camera frames to judge them by; paused; error (a serious one, still
 * printing); stalled (no progress); offline (no word from its printer 5 minutes); camera (no picture);
 * finished; failed (failed, cancelled or stopped, as `reason` says). Each once per job, and a pause,
 * outage or stalled layer once each. `attachments` are frames from as it was told, which a wake shows
 * its turn; `camera` why there are none.
 */
export const Milestone = defineEvent(
  "printers.milestone",
  1,
  Schema.Struct({
    ...who,
    what: Schema.Literals(MILESTONES),
    file: Schema.String,
    job: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    layer: Schema.Finite,
    layers: Schema.Finite,
    percent: Schema.Finite,
    endsAt: Schema.NullOr(Schema.Finite),
    camera: Schema.optionalKey(Schema.String),
    attachments: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          blob: Schema.String,
          name: Schema.String,
          type: Schema.String,
          size: Schema.Finite,
        }),
      ),
    ),
  }),
)

export const EVENTS = [
  StateChanged,
  PrinterRenamed,
  JobStarted,
  JobProgress,
  JobFinished,
  JobFailed,
  JobPaused,
  JobRecovered,
  StartFailed,
  JobLost,
  TimelapseSaved,
  TimelapseFailed,
  FilamentRanOut,
  PrinterError,
  SlotsChanged,
  CameraUnreachable,
  CameraUnreachableEnded,
  Vitals,
  WatchCaught,
  Milestone,
  Heartbeat,
]
