// A print's milestones, for the work that watches it: started, first layers down, paused, an error,
// stalled, its printer offline, its camera giving nothing, finished or failed. Each is told once.
// Read from where things stand, not from the change that led there: what was told is kept with the job
// (jobs.json), so a report repeated or a restart tells nothing twice, and what came while the
// extension was down is told when it's back. Pure, given the time; app.ts takes the pictures and emits.
import type { MILESTONES } from "./events.ts"
import type { Job } from "./jobs.ts"
import { isActive } from "./state.ts"
import type { Alert, View } from "./state.ts"
import { LOST_MS } from "./track.ts"

export type What = (typeof MILESTONES)[number]

/** The layer whose start means the first is down (layer 1 is the first going down, 0 getting ready). */
const FIRST_DOWN = 2
/** And at least this long printing, so a quick plate's sender has its watch set by then. */
export const FIRST_MS = 3 * 60_000
/** A pause this long is one; shorter, the printer or the extension recovered it. */
export const PAUSE_MS = 30_000
/** Printing with no new layer, percent or minute left for this long is stalled. Real prints' longest
 * was under 5 minutes (443 steps of five prints, Dec 31). */
export const STALL_MS = 15 * 60_000
/** Before its first layer, heating, soaking and calibrating move nothing for longer. */
export const STALL_READY_MS = 45 * 60_000
/** A camera with no fresh picture this long, looked at again and again, gives nothing. */
export const CAMERA_MS = 10 * 60_000

/** One to tell: `key` is what's kept as told, `id` names this occurrence for good. */
export interface Due {
  readonly what: What
  readonly key: string
  readonly id: string
  readonly reason?: string
  /** How many camera frames go with it. */
  readonly frames: number
}

/** What's followed of a running job between reports; lost in a restart, which only starts a stall's count again. */
export interface Follow {
  readonly job: string
  /** Its layer, percent and minutes left when they last moved. */
  readonly mark: string
  readonly movedAt: number
  /** Whether its own layer count has shown: a printer starting a job can go on saying the last one's. */
  readonly own: boolean
  /** When its first layer was first seen going down. */
  readonly printingAt: number | null
}

export interface Around {
  /** When the printer last reported; 0 when it hasn't since the extension started. */
  readonly heardAt: number
  /** When the extension's own reading last resumed: silence before is its own. */
  readonly readingSince: number
  /** Something is recovering it on its own now (a start's known pauses, the sleeve's false alarm). */
  readonly recovering: boolean
  /** Error codes new in this report. */
  readonly errors: readonly Alert[]
  /** Since when its camera gives nothing, or null. */
  readonly darkSince: number | null
}

/** What was told of a job. One running since before this was kept began, and its first layer may be past. */
export const toldOf = (job: Job): readonly string[] =>
  job.told ?? (job.layer >= FIRST_DOWN ? ["started", "first_layer"] : ["started"])

/**
 * Whether a code says something's wrong: a print error, or an HMS code marked fatal or serious (its
 * second word's high half, 1 or 2). The rest (lubrication due, a door open, no USB drive) is upkeep.
 */
export const serious = (code: string) => {
  if (code.length === 8) {
    return true
  }
  const severity = Number.parseInt(code.slice(8, 12), 16)
  return severity === 1 || severity === 2
}

const wordsOf = (errors: readonly Alert[]) => errors.map((x) => x.text ?? x.code).join("; ")
const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`

/** A job's end, when it hasn't been told: one that ended before this was kept isn't news. */
export const endOf = (job: Job): Due | null => {
  if (job.endedAt === null || job.told === undefined || job.told.includes("ended")) {
    return null
  }
  const done = job.outcome === "finished"
  const reason = [done ? "" : job.outcome, job.reason ?? ""].filter(
    (s) => s !== "" && s !== "failed",
  )
  return {
    what: done ? "finished" : "failed",
    key: "ended",
    id: `${job.id}:ended`,
    ...(reason.length === 0 ? {} : { reason: reason.join(": ") }),
    frames: 1,
  }
}

/** When its first layer is counted from: as first seen going down, or its start once that's long past. */
const printingSince = (v: View, job: Job, own: boolean, late: boolean, now: number) => {
  if (v.state !== "RUNNING" || !own || v.layer < 1) {
    return null
  }
  return late ? (job.startedAt ?? now) : now
}

const moved = (before: Follow | undefined, v: View, job: Job, now: number): Follow => {
  const mark = `${v.layer}/${v.percent}/${v.minutesLeft}`
  const same = before?.job === job.id ? before : undefined
  const printing = v.online && v.state === "RUNNING"
  // First followed well after its start (a restart), what it says is its own, and its sender long answered.
  const late = same === undefined && now - (job.startedAt ?? now) >= FIRST_MS
  const own = same?.own === true || late || (v.online && v.layer < FIRST_DOWN)
  return {
    job: job.id,
    mark,
    movedAt: same?.mark === mark && printing ? same.movedAt : now,
    own,
    printingAt: same?.printingAt ?? printingSince(v, job, own, late, now),
  }
}

/** A printing job's: its first layers down, an error, no progress, its camera. */
const printing = (v: View, job: Job, follow: Follow, now: number, a: Around): Due[] => {
  const due: Due[] = []
  const printed = follow.printingAt === null ? 0 : now - follow.printingAt
  if (v.layer >= FIRST_DOWN && printed >= FIRST_MS) {
    due.push({ what: "first_layer", key: "first_layer", id: `${job.id}:first_layer`, frames: 2 })
  }
  const errors = a.errors.filter((x) => serious(x.code))
  if (errors.length > 0) {
    const key = `error:${errors.map((x) => x.code).join("+")}`
    due.push({ what: "error", key, id: `${job.id}:${key}`, reason: wordsOf(errors), frames: 1 })
  }
  const still = now - Math.max(follow.movedAt, a.readingSince)
  if (still >= (v.layer >= 1 ? STALL_MS : STALL_READY_MS)) {
    const key = `stalled:${v.layer}`
    const reason = `no progress for ${minutes(still)}${v.stage === undefined ? "" : ` (${v.stage})`}`
    due.push({ what: "stalled", key, id: `${job.id}:${key}`, reason, frames: 1 })
  }
  if (a.darkSince !== null && now - a.darkSince >= CAMERA_MS) {
    const reason = `no picture for ${minutes(now - a.darkSince)}`
    due.push({ what: "camera", key: "camera", id: `${job.id}:camera`, reason, frames: 0 })
  }
  return due
}

/** What's due of a printer's job now, and what's followed of it. `back`: told keys that are over. */
export const milestones = (
  before: Follow | undefined,
  v: View,
  job: Job,
  now: number,
  a: Around,
): { readonly follow: Follow; readonly due: readonly Due[]; readonly back: readonly string[] } => {
  const follow = moved(before, v, job, now)
  const told = toldOf(job)
  const untold = (all: readonly Due[]) => all.filter((d) => !told.includes(d.key))
  if (job.endedAt !== null) {
    // A start stopped to be sent again isn't the print's end: its next job takes its place.
    const end = a.recovering ? null : endOf(job)
    return { follow, due: end === null ? [] : [end], back: [] }
  }
  if (!v.online) {
    const since = Math.max(a.heardAt, a.readingSince)
    const quiet = now - since
    const reason = `no word from it for ${minutes(quiet)}`
    const id = `${job.id}:offline:${since}`
    const off: Due = { what: "offline", key: "offline", id, reason, frames: 0 }
    return { follow, due: quiet >= LOST_MS ? untold([off]) : [], back: [] }
  }
  const due: Due[] = []
  if (isActive(v.state)) {
    due.push({ what: "started", key: "started", id: `${job.id}:started`, frames: 0 })
  }
  if (v.state === "RUNNING") {
    due.push(...printing(v, job, follow, now, a))
  }
  if (v.state === "PAUSE" && !a.recovering && job.pausedAt !== undefined) {
    const key = `paused:${job.pausedAt}`
    const reason = job.reason ?? wordsOf(v.errors)
    if (now - job.pausedAt >= PAUSE_MS) {
      due.push({
        what: "paused",
        key,
        id: `${job.id}:${key}`,
        ...(reason === "" ? {} : { reason }),
        frames: 1,
      })
    }
  }
  return { follow, due: untold(due), back: told.includes("offline") ? ["offline"] : [] }
}

/** The watch to set for a print, as the expect tool takes it: its work wakes on what needs a look, until it ends. */
export const watchFor = (printer: string, name: string, file: string) => {
  const where = [
    { field: "type", op: "==", value: "printers.milestone" },
    { field: "payload.printer", op: "==", value: printer },
    { field: "payload.file", op: "==", value: file },
  ]
  return {
    id: `print-${printer}-${file}`,
    what: `${file} on ${name}: first_layer, judge it from the attached frames (no status or camera call) and end on nothing when it's good; paused, error, stalled, offline or camera, act on the reason and frame; finished or failed, do what comes next`,
    when: {
      from: "events",
      where: [...where, { field: "payload.what", op: "!=", value: "started" }],
    },
    check: {
      from: "events",
      where: [...where, { field: "payload.what", op: "in", value: ["finished", "failed"] }],
    },
  }
}
