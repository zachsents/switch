// Bambu printers on the LAN as an extension, the only thing that talks to them: one MQTT session and
// one camera stream each, filament, job control, the whole print (check, plan, purge, upload, start),
// timelapses, light keeping, job history and alerts. Events for what changes; a widget per printer in
// Jot: its line, filament and live camera.
//
// Commands go to real printers only with PRINTERS_COMMANDS=on; PRINTERS_SIM=on runs two simulated
// printers instead, which take every command.
import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer, Schema } from "effect"

import {
  answer,
  AppEvents,
  Asks,
  Caller,
  defineApp,
  Host,
  openSealed,
  sealedKey,
  tool,
  writeFileAtomic,
} from "switch-ext-kit"
import type { AsksService, Draft, WidgetDef } from "switch-ext-kit"
import { Camera, eyeFor } from "./camera.ts"
import { decodePlate, listOf, pick, skipObjects, skippedOf } from "./skip.ts"
import { JUDGE, MODE as WATCH_MODE, SCREEN, SECOND, verdicts, Watch, WATCH_MS } from "./watch.ts"
import type { Plate as PlateObjects } from "./skip.ts"
import {
  addPrinter,
  COMMANDS,
  configured,
  hasEnvFile,
  modelOf,
  readConnection,
  removePrinter,
  SIM,
  writeHost,
  writeName,
} from "./config.ts"
import type { Printer } from "./config.ts"
import { presetFor } from "./filaments.ts"
import { ftpsCard } from "./files.ts"
import type { Card } from "./files.ts"
import { history, loadJobs, printingMs, record, saveJobs } from "./jobs.ts"
import type { Job, JobTimelapse } from "./jobs.ts"
import { libraryJson, WORK } from "./lib.ts"
import { Link, mqttDial } from "./link.ts"
import type { Reply } from "./link.ts"
import { noActivities } from "./live.ts"
import type { LiveActivities, PrintActivity } from "./live.ts"
import {
  changeFilament,
  extrude,
  extrusion,
  filamentSetting,
  fromLibrary,
  jobControl,
  ledctrl,
  printSpeed,
  unload,
  xcamControl,
} from "./payloads.ts"
import { Reach } from "./reach.ts"
import { RTSPS_MODELS, RTSPS_PORT } from "./rtsps.ts"
import { SIM_PRINTERS, simCard, simDial, simEye } from "./sim.ts"
import {
  EVENTS,
  FilamentRanOut,
  JobFailed,
  JobFinished,
  JobProgress,
  JobRecovered,
  StartFailed,
  JobStarted,
  PrinterError,
  PrinterRenamed,
  SlotsChanged,
  CameraUnreachable,
  CameraUnreachableEnded,
  StateChanged,
  Vitals,
  Milestone,
  WatchCaught,
} from "./events.ts"
import {
  isActive,
  plateMarkerOf,
  RefusedError,
  slotsOf,
  takesJson,
  trayTempOf,
  viewOf,
} from "./state.ts"
import {
  askedOf,
  heaterOf,
  HEATERS,
  heatRequest,
  MIN_EXTRUDE_C,
  millimeters,
  targetOf,
  worthTelling,
} from "./heat.ts"
import type { Told } from "./heat.ts"
import { busyWhy, faultAfterSend, progressOf, within } from "./sending.ts"
import type { Sending } from "./sending.ts"
import { codesOf, GOALS, HOMING, Start } from "./start.ts"
import type { Hands, StartResult } from "./start.ts"
import { Judge } from "./wait.ts"
import type { Verdict } from "./wait.ts"
import type { HeaterKey, Raw, View } from "./state.ts"
import { makingTools } from "./making.ts"
import { INTERVAL_S, MIN_INTERVAL_S, plateStem, Recorders, timelapseRoot } from "./timelapse.ts"
import { holdSleeve, pausedOnSleeve, resumeSleeve } from "./sleeve.ts"
import { GONE_MS, heldErrors, track } from "./track.ts"
import { BEAT_MS, heartbeat } from "./vitals.ts"
import { plateRoute, tunnelUpload } from "./tunnel.ts"
import type { Seen, Tracked } from "./track.ts"
import { endOf, milestones, PAUSE_MS, toldOf, watchFor } from "./milestones.ts"
import type { Due, Follow } from "./milestones.ts"
import { Dark, shoot } from "./frames.ts"
import { controlsFor, lineOf, readStock, swapJot, writeStock } from "./board.ts"

const APP = "printers"

const PRINTERS: readonly Printer[] = SIM ? SIM_PRINTERS : configured()

// ── Printers ──

const HMS_DIRS = [
  path.join(homedir(), "Library", "Application Support", "BambuStudio", "hms"),
  "/Applications/BambuStudio.app/Contents/Resources/hms",
]

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x)

const field = (x: unknown, key: string): unknown => (isRecord(x) ? x[key] : undefined)

/** One HMS table's English texts, by code. */
const textsIn = (table: unknown, into: Map<string, string>) => {
  const data = field(table, "data")
  for (const part of [
    field(field(data, "device_error"), "en"),
    field(field(data, "device_hms"), "en"),
  ]) {
    for (const e of Array.isArray(part) ? part : []) {
      const ecode = field(e, "ecode")
      const intro = field(e, "intro")
      if (
        typeof ecode === "string" &&
        typeof intro === "string" &&
        !into.has(ecode.toUpperCase())
      ) {
        into.set(ecode.toUpperCase(), intro)
      }
    }
  }
}

/** Bambu's English texts for error codes, from Bambu Studio's HMS tables; codes alone without. */
const loadTexts = () => {
  const texts = new Map<string, string>()
  for (const dir of HMS_DIRS.filter((d) => existsSync(d))) {
    for (const f of readdirSync(dir).filter((x) => /^hms_en_.+\.json$/u.test(x))) {
      try {
        textsIn(JSON.parse(readFileSync(path.join(dir, f), "utf-8")), texts)
      } catch {
        // A table that won't parse: its codes show bare.
      }
    }
  }
  return texts
}

interface Entry {
  /** Replaced when it's renamed. */
  printer: Printer
  readonly link: Link
  readonly camera: Camera
  /** Its camera watched for being cut off while its status is up (reach.ts). */
  readonly reach: Reach
}

const ignore = () => {
  // The iPhone's tool failing must not stop the extension.
}

/** The filament fed to the toolhead now (its brand unless Generic), else the external spool's. */
export const filamentOf = (v: View) => {
  const fed = v.slots.find((s) => s.active && s.loaded && s.type !== undefined)
  if (fed?.type !== undefined) {
    return fed.brand === undefined || fed.brand === "" || fed.brand === "Generic"
      ? fed.type
      : `${fed.brand} ${fed.type}`
  }
  return v.spool?.type ?? ""
}

const activityOf = (v: View): PrintActivity => ({
  printer: v.id,
  name: v.name,
  file: v.file ?? "",
  phase: v.phase,
  percent: v.percent,
  layer: v.layer,
  layers: v.layers,
  filament: filamentOf(v),
  endsAt: v.endsAt,
})

// ── Heat holds ──

/** How long a heat hold lasts unless it's given more. */
export const HOLD_MS = 45 * 60_000
/** A hold's targets are set again only once they've been off this long, so a print starting isn't
 * fought, and never more often than every five seconds. */
const SETTLE_MS = 2000
const RESEND_MS = 5000
/** The printer's own filament routines' stages (changing, unloading, loading): a hold waits. */
const FILAMENT_STAGES = new Set([4, 22, 24])

/**
 * Heat kept on an idle printer: it drops an idle target by itself, so the hold sets it again
 * until it runs out (then cools the printer), a job starts, or it's let go.
 */
export interface Hold {
  /** Each heater's target held. */
  targets: Partial<Record<HeaterKey, number>>
  until: number
  slippedAt: number | undefined
  sentAt: number
}

/** Each heater's target sent, one request each. */
const sendTargets = async (link: Link, targets: Partial<Record<HeaterKey, number>>) => {
  for (const key of HEATERS) {
    const t = targets[key]
    if (t !== undefined) {
      // One at a time, as the printer answers them.
      // oxlint-disable-next-line no-await-in-loop
      await link.send(heatRequest(link.raw, key, t, link.nextSeq()))
    }
  }
}

/** What print sent, by printer: its job keeps the light on when it shows within the hour. */
interface Sent {
  readonly file: string
  readonly at: number
  readonly light: boolean
  /** The caller's space, if the core said. */
  readonly space: string | null
}
const SENT_MS = 3_600_000
/** The chamber light is sent again at most this often while a job keeps it on. */
const LIGHT_MS = 300_000
/** Printers down this long are listened for by serial, at most every REHOME_MS. */
const DOWN_MS = 600_000
/**
 * A gap this long between any two of the extension's looks is its own, not the printers': its machine
 * asleep, or it stopped. While it runs, each printer's link reports, asks for a report or redials well
 * inside it (a full report after 30 s of quiet, a drop at 75 s, a redial at most a minute apart).
 */
const READER_GAP_MS = 120_000
const REHOME_MS = 1_800_000

/** Each printer's last print's spool signature (the CLI's last-spool-<id>.json), in the extension's folder. */
const LAST_SPOOL = path.resolve("last-spool.json")
/** A vision model's answer through the host (models/see). */
const sight = Schema.Struct({ text: Schema.String, ms: Schema.Number, cost: Schema.Number })

const decodeSpools = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
)
const lastSpools = (): Record<string, unknown> => {
  if (!existsSync(LAST_SPOOL)) {
    return {}
  }
  const read = decodeSpools(readFileSync(LAST_SPOOL, "utf-8"))
  return read._tag === "Some" ? read.value : {}
}
const keepSpool = (id: string, signature: unknown) => {
  writeFileSync(`${LAST_SPOOL}.tmp`, JSON.stringify({ ...lastSpools(), [id]: signature }))
  renameSync(`${LAST_SPOOL}.tmp`, LAST_SPOOL)
}

export class Printers extends Context.Service<
  Printers,
  {
    readonly entries: readonly Entry[]
    readonly view: (e: Entry) => View
    readonly card: Card
    /** Heat holds, by printer id. */
    readonly holds: Map<string, Hold>
    /** When the plate a printer shows finished, as its kept job says; null if not seen. */
    readonly doneAt: (v: View) => number | null
    readonly emit: (draft: Draft) => void
    /** Each printer's job, by printer id. */
    readonly jobs: ReadonlyMap<string, Job>
    readonly sent: Map<string, Sent>
    readonly recorders: Recorders
    /** Each printer's print start, watched to its first layer, by printer id. */
    readonly starts: Map<string, Start>
    /** Each printer's start still on its way (uploading, or sent and not yet shown), by printer id. */
    readonly sending: Map<string, Sending>
    /** Starts a printer's session, camera and reports, as it is when the extension starts. */
    readonly add: (printer: Printer) => void
    /** Stops a printer's session and camera and forgets its state. */
    readonly drop: (id: string) => void
    /** The print watcher (watch.ts): null when no host answers models. */
    readonly watch: Watch | null
  }
>()("switch/printers/Printers") {
  static readonly layer = (options: { readonly activities?: LiveActivities } = {}) =>
    Layer.effect(
      Printers,
      Effect.gen(function* making() {
        const events = yield* AppEvents
        const hosted = yield* Effect.serviceOption(Host)
        const asks = yield* Effect.serviceOption(Asks)
        const activities = options.activities ?? noActivities
        const texts = loadTexts()
        const emit = (draft: Draft) => {
          Effect.runFork(Effect.ignore(events.emit(draft)))
        }

        const entries: Entry[] = []
        const holds = new Map<string, Hold>()
        const view = (e: Entry): View => {
          const v = viewOf(e.printer, e.link.raw, e.link.online(), texts, Date.now())
          const h = holds.get(e.printer.id)
          return h ? { ...v, hold: { ...h.targets, until: h.until } } : v
        }

        /** A printer's work done again at `at` (a hold's end, settle or resend; the light's retry; the end of a
         * drop's grace), which no report may mark: one timer per printer, at the earliest asked. */
        const wakes = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>()
        const wakeAt = (e: Entry, at: number) => {
          const { id } = e.printer
          const w = wakes.get(id)
          if (w && w.at <= at) {
            return
          }
          clearTimeout(w?.timer)
          // periodic: a one-shot at a deadline on the clock (a hold or retry ending), only while one is pending
          const timer = setTimeout(
            () => {
              wakes.delete(id)
              react(e)
            },
            Math.max(0, at - Date.now()),
          )
          wakes.set(id, { at, timer })
        }

        /** Keeps a printer's hold: its targets set again when they slip, the printer cooled when it runs out. */
        const keep = (e: Entry) => {
          const { id } = e.printer
          const h = holds.get(id)
          const { link } = e
          if (!h || !link.online()) {
            return
          }
          const { raw } = link
          if (isActive(stateOf(raw))) {
            // A job took over the heaters: the hold is done.
            holds.delete(id)
            return
          }
          if (typeof raw.stg_cur === "number" && FILAMENT_STAGES.has(raw.stg_cur)) {
            return
          }
          const now = Date.now()
          if (now >= h.until) {
            holds.delete(id)
            const off = Object.fromEntries(Object.keys(h.targets).map((k) => [k, 0]))
            sendTargets(link, off).catch(ignore)
            return
          }
          wakeAt(e, h.until)
          const slipped = HEATERS.some(
            (k) => h.targets[k] !== undefined && targetOf(raw, k) !== h.targets[k],
          )
          if (!slipped) {
            h.slippedAt = undefined
            return
          }
          h.slippedAt ??= now
          if (now - h.slippedAt >= SETTLE_MS && now - h.sentAt >= RESEND_MS) {
            h.sentAt = now
            sendTargets(link, h.targets).catch(ignore)
          }
          wakeAt(e, Math.max(h.slippedAt + SETTLE_MS, h.sentAt + RESEND_MS))
        }

        const seen = new Map<string, Seen>()
        /** Each printer's heaters as last told (printers.vitals). */
        const told = new Map<string, Told>()
        const tell = (v: View, now: number) => {
          if (v.online && worthTelling(told.get(v.id), v.heaters, now)) {
            told.set(v.id, { heaters: v.heaters, at: now })
            emit(Vitals.make({ printer: v.id, name: v.name, heaters: [...v.heaters] }))
          }
        }
        /** Each printer's error codes told and not cleared, as last written to ERRORS_FILE. */
        const toldErrors = loadErrors()
        const keepErrors = (id: string, errors: ReadonlyMap<string, number>) => {
          const was = toldErrors.get(id) ?? new Map<string, number>()
          const same =
            was.size === errors.size &&
            [...errors].every(([code, at]) => at - (was.get(code) ?? -Infinity) < ERRORS_KEEP_MS)
          if (!same) {
            toldErrors.set(id, new Map(errors))
            saveErrors(toldErrors)
          }
        }
        /** Each printer's job, kept across restarts: its duration, its plate's "Done 12:23 AM". */
        const jobs = loadJobs()
        const sent = new Map<string, Sent>()
        const setJob = (j: Job) => {
          jobs.set(j.printer, j)
          saveJobs(jobs)
          record(j)
        }

        /** A job's chamber light kept on while it runs. */
        const keepLight = (e: Entry) => {
          const j = jobs.get(e.printer.id)
          const now = Date.now()
          if (j?.keepLight !== true || j.endedAt !== null || !e.link.online()) {
            return
          }
          const v = view(e)
          if (isActive(v.state) && v.light === false && now - j.lightAt > LIGHT_MS) {
            const lit = { ...j, lightAt: now }
            jobs.set(lit.printer, lit)
            saveJobs(jobs)
            e.link.send(ledctrl(e.link.nextSeq(), true)).catch(ignore)
          } else if (isActive(v.state) && v.light === false) {
            wakeAt(e, j.lightAt + LIGHT_MS + 1)
          }
        }

        /**
         * A pause on 05008093 (nozzle silicone sleeve not installed, a false alarm on the P2S) resumed
         * on its own, its pause and error held back; told the usual way only if it won't resume.
         */
        const sleeving = new Map<string, Draft[]>()
        const holdUp = (e: Entry, held: Draft[]) => {
          const { id } = e.printer
          const open = sleeving.get(id)
          if (open) {
            open.push(...held)
            return
          }
          sleeving.set(id, [...held])
          console.error(`${id}: paused on the sleeve code 05008093, resuming`)
          const resuming = async () => {
            let ok = false
            try {
              ok = await resumeSleeve({
                resume: async () => {
                  await resumeJob(e)
                },
                stillPaused: () => e.link.online() && pausedOnSleeve(view(e)),
                wait: async (ms) => {
                  await Bun.sleep(ms)
                },
              })
              if (!ok) {
                console.error(`${id}: wouldn't resume after 05008093, telling it`)
              }
            } catch (error) {
              console.error(`${id}: sleeve resume failed: ${String(error)}`)
            }
            const kept = sleeving.get(id) ?? []
            sleeving.delete(id)
            for (const d of ok ? [] : kept) {
              emit(d)
            }
          }
          void resuming()
        }

        const starts = new Map<string, Start>()
        const follows = new Map<string, Follow>()
        /** Milestones being told (their frames taken), and until when one that couldn't be waits. */
        const telling = new Map<string, number>()
        const TELL_AGAIN_MS = 60_000
        /** What a job's told of changed: kept with it, or on its history's line once another took its place. */
        const keepTold = (job: Job, change: (keys: readonly string[]) => readonly string[]) => {
          const now = jobs.get(job.printer)
          const at = now?.id === job.id ? now : (history().find((x) => x.id === job.id) ?? job)
          const next = { ...at, told: [...change(toldOf(at))] }
          if (now?.id === job.id) {
            setJob(next)
          } else {
            record(next)
          }
        }
        /** Whether what came while its frames were taken is the one to tell: an error's pause, a print's end. */
        const overtaken = (job: Job, d: Due, v: View) => {
          const now = jobs.get(job.printer)
          return (
            (d.what === "error" && v.state === "PAUSE") ||
            (d.what === "first_layer" && (now?.id !== job.id || now.endedAt !== null))
          )
        }
        /** A milestone's frames taken, its event emitted (its id the same each time, so the brain keeps one), then kept as told. */
        const tellMilestone = async (e: Entry, job: Job, d: Due) => {
          if ((telling.get(d.id) ?? 0) > Date.now()) {
            return
          }
          telling.set(d.id, Infinity)
          try {
            const shots =
              d.frames === 0
                ? undefined
                : await shoot(
                    {
                      frame: async () => await e.camera.frame(),
                      problem: () => e.camera.problem,
                      blob: putBlob,
                    },
                    e.printer.id,
                    d.frames,
                  )
            const v = view(e)
            if (overtaken(job, d, v)) {
              telling.delete(d.id)
              return
            }
            const same = v.online && jobs.get(v.id)?.id === job.id
            await Effect.runPromise(
              events.emit({
                ...Milestone.make({
                  printer: v.id,
                  name: v.name,
                  what: d.what,
                  file: job.file,
                  job: job.id,
                  ...(d.reason === undefined ? {} : { reason: d.reason.slice(0, 300) }),
                  layer: same ? v.layer : job.layer,
                  layers: same ? v.layers : job.layers,
                  percent: same ? v.percent : 0,
                  endsAt: same ? v.endsAt : null,
                  ...shots,
                }),
                id: `milestone:${d.id}`,
              }),
            )
            const dark = d.what === "first_layer" && shots?.camera !== undefined
            keepTold(job, (keys) => [...keys, d.key, ...(dark ? ["camera"] : [])])
            telling.delete(d.id)
          } catch (error) {
            telling.set(d.id, Date.now() + TELL_AGAIN_MS)
            console.error(
              `milestone ${d.id}: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        const darks = new Map<string, Dark>()
        /** What's due of a printer's job told: on each of its reports, from where it stands. */
        const mark = (e: Entry, errors: View["errors"]) => {
          const { id } = e.printer
          const job = jobs.get(id)
          if (job === undefined) {
            return
          }
          if (job.endedAt === null && job.told === undefined) {
            // One running since before these were kept: followed from here, its end told too.
            keepTold(job, (keys) => keys)
          }
          const v = view(e)
          const now = Date.now()
          const dark = darks.get(id) ?? new Dark(async () => await e.camera.frame())
          darks.set(id, dark)
          dark.look(
            v.online &&
              v.state === "RUNNING" &&
              v.layer >= 1 &&
              job.endedAt === null &&
              !toldOf(job).includes("camera"),
            now,
          )
          const out = milestones(follows.get(id), v, job, now, {
            heardAt: e.link.seenAt,
            readingSince,
            recovering: starts.get(id)?.recovering === true || sleeving.has(id),
            errors,
            darkSince: dark.since,
          })
          follows.set(id, out.follow)
          if (out.back.length > 0) {
            keepTold(job, (keys) => keys.filter((k) => !out.back.includes(k)))
          }
          for (const d of out.due) {
            void tellMilestone(e, job, d)
          }
          if (v.state === "PAUSE" && job.pausedAt !== undefined && now - job.pausedAt < PAUSE_MS) {
            wakeAt(e, job.pausedAt + PAUSE_MS)
          }
        }

        /** The end of a job replaced before its end was seen, which no later look finds. */
        const replaced = (e: Entry, changed: readonly Job[]) => {
          const last = changed.at(-1)
          for (const j of changed) {
            const end = j.id === last?.id ? null : endOf(j)
            if (end !== null && starts.get(e.printer.id)?.recovering !== true) {
              void tellMilestone(e, j, { ...end, frames: 0 })
            }
          }
        }

        /** A job print sent, as it shows: with the light and the space it was sent with. */
        const ours = (j: Job, now: number): Job => {
          const s = sent.get(j.printer)
          return jobs.get(j.printer)?.id !== j.id &&
            s !== undefined &&
            plateStem(s.file) === j.file &&
            now - s.at < SENT_MS
            ? { ...j, keepLight: s.light, ...(s.space === null ? {} : { space: s.space }) }
            : j
        }
        /** The print's Live Activity. */
        const show = ({ kind, key }: NonNullable<Tracked["activity"]>, v: View) => {
          const run =
            kind === "start"
              ? activities.start(key, activityOf(v), jobs.get(v.id)?.space)
              : activities[kind](key, activityOf(v))
          run.catch(ignore)
        }

        /** What changed since this printer's last report, as events, its job and the print's activity. */
        const step = (e: Entry) => {
          const v = view(e)
          const now = Date.now()
          const stage = typeof e.link.raw.stg_cur === "number" ? e.link.raw.stg_cur : undefined
          const kept = jobs.get(v.id)
          const before = seen.get(v.id)
          const out = track(before, v, stage, now, kept, e.link.seenAt || now, readingSince)
          tell(v, now)
          if (out.seen) {
            // A first look carries on from the codes told before a restart that haven't cleared.
            const errors =
              before === undefined
                ? heldErrors(toldErrors.get(v.id) ?? new Map(), v, now)
                : out.seen.errors
            seen.set(v.id, { ...out.seen, errors })
            keepErrors(v.id, errors)
          }
          for (const j of out.jobs) {
            setJob(ours(j, now))
          }
          const sleeve = holdSleeve(v, out.drafts)
          if (sleeve.held.length > 0) {
            holdUp(e, sleeve.held)
          }
          for (const d of sleeve.pass) {
            if (
              e.printer.jobOutcomes ||
              (d.type !== JobFinished.type && d.type !== JobFailed.type)
            ) {
              emit(d)
            }
          }
          if (out.activity) {
            show(out.activity, v)
          }
          replaced(e, out.jobs)
          const was = before?.errors
          mark(e, was === undefined ? [] : v.errors.filter((x) => !was.has(x.code)))
        }

        const recorders = new Recorders({
          raw: (id) => {
            const e = entries.find((x) => x.printer.id === id)
            return e?.link.online() === true ? e.link.raw : undefined
          },
          camera: (id) => {
            const e = entries.find((x) => x.printer.id === id)
            if (!e) {
              throw new Error(`No printer ${id}`)
            }
            return e.camera
          },
          name: (id) => entries.find((x) => x.printer.id === id)?.printer.name ?? id,
          job: (id) => {
            const j = jobs.get(id)
            return j?.endedAt === null ? j.id : undefined
          },
          timelapse: (printer: string, job: string, tl: JobTimelapse) => {
            const j = jobs.get(printer)
            if (j?.id === job) {
              setJob({ ...j, timelapse: tl })
              return
            }
            const old = history().find((x) => x.id === job)
            if (old) {
              record({ ...old, timelapse: tl })
            }
          },
          emit,
        })
        recorders.resume()

        /** Down printers heard at a new address (DHCP moved them) get their env file's host rewritten. */
        const downSince = new Map<string, number>()
        /** When the extension last looked at any printer, and when its reading last resumed after a gap of
         * its own (READER_GAP_MS): a printer's silence or drop is only counted from there. */
        let lookedAt = Date.now()
        let readingSince = lookedAt
        const looked = () => {
          const now = Date.now()
          if (now - lookedAt > READER_GAP_MS) {
            console.error(
              `reading resumed after ${Math.round((now - lookedAt) / 1000)} s of our own`,
            )
            readingSince = now
            for (const id of downSince.keys()) {
              downSince.set(id, now)
            }
          }
          lookedAt = now
        }
        let rehomedAt = 0
        /** Why finding moved printers failed, until it next works or none is down. */
        let rehomeProblem: string | null = null
        const rehome = async () => {
          const now = Date.now()
          const down = entries.filter((e) => now - (downSince.get(e.printer.id) ?? now) > DOWN_MS)
          if (down.length === 0) {
            rehomeProblem = null
          }
          if (SIM || down.length === 0 || now - rehomedAt < REHOME_MS) {
            return
          }
          rehomedAt = now
          const serials = new Map(down.map((e) => [readConnection(e.printer.id).serial, e]))
          const heard = Schema.decodeUnknownSync(
            Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
          )(
            await libraryJson(
              ["listen", ...[...serials.keys()].flatMap((x) => ["--serial", x])],
              60_000,
            ),
          )
          for (const [serial, host] of Object.entries(heard)) {
            const e = serials.get(serial)
            if (e && readConnection(e.printer.id).host !== host) {
              console.error(
                `${e.printer.id}: moved to ${host} (heard by serial); rewrote its env file`,
              )
              writeHost(e.printer.id, host)
              e.link.reconnect()
            }
          }
          rehomeProblem = null
        }

        /** Work on a printer's reports that threw, by printer and part, until that part works again:
         * one printer's failing never stops the rest. */
        const broken = new Map<string, Map<string, string>>()
        const guard = (e: Entry, part: string, work: (e: Entry) => void) => {
          const { id } = e.printer
          try {
            work(e)
            broken.get(id)?.delete(part)
          } catch (error) {
            const words = error instanceof Error ? error.message : String(error)
            const parts = broken.get(id) ?? new Map<string, string>()
            if (parts.get(part) !== words) {
              console.error(`${id} ${part}: ${words}`)
            }
            parts.set(part, words)
            broken.set(id, parts)
          }
        }

        let beatAt = 0
        let lastFailing: string | null = null
        /** The heartbeat: every BEAT_MS, and at once when what's failing changes. */
        const beat = () => {
          const now = Date.now()
          const { draft, failing } = heartbeat(
            entries.map((e) => {
              const online = e.link.online()
              return {
                id: e.printer.id,
                name: e.printer.name,
                online,
                problem: e.link.problem,
                downFor: online ? 0 : now - (downSince.get(e.printer.id) ?? now),
                errors: [...(broken.get(e.printer.id) ?? [])].map(
                  ([part, words]) => `${part} failed: ${words}`,
                ),
              }
            }),
            rehomeProblem === null ? [] : [`Finding moved printers: ${rehomeProblem}`],
          )
          if (failing !== lastFailing || now - beatAt >= BEAT_MS) {
            beatAt = now
            lastFailing = failing
            emit(draft)
          }
        }

        const byId = (id: string) => {
          const e = entries.find((x) => x.printer.id === id)
          if (!e) {
            throw new Error(`No printer ${id}`)
          }
          return e
        }
        const watch =
          hosted._tag === "Some" && asks._tag === "Some"
            ? new Watch({
                // models/see straight through the host: the kit published to npm may not have see yet.
                see: async (model, system, prompt, images) =>
                  await Effect.runPromise(
                    hosted.value.request(
                      "models/see",
                      {
                        model,
                        system,
                        prompt,
                        images: images.map((i) => Buffer.from(i).toString("base64")),
                      },
                      sight,
                    ),
                  ),
                frame: async (id) => {
                  const f = await byId(id).camera.frame()
                  return f && { jpeg: f.jpeg, at: f.at, live: f.source === "live" }
                },
                objects: async (file) => {
                  const plate = await plateOf(file)
                  return plate?.objects ?? null
                },
                skip: async (id, ids) => {
                  const now = await skipOn(byId(id), ids)
                  return `skipped: ${now.join(", ")}`
                },
                pause: async (id) => {
                  const { link } = byId(id)
                  await sendAndConfirm(
                    link,
                    jobControl(link.nextSeq(), "pause"),
                    (r) => stateOf(r) === "PAUSE",
                    15_000,
                  )
                },
                card: async (c) => {
                  const opened = await Effect.runPromise(
                    asks.value.open({
                      title: c.title,
                      body: c.body,
                      kind: c.options.length > 0 ? "question" : "task",
                      ...(c.options.length > 0
                        ? { options: [...c.options], answerTo: "watch_answer" }
                        : {}),
                      urgent: c.urgent,
                      attachments: c.frames.map((blob, i) => ({
                        name: `${c.printer}-${i === 0 ? "before" : "now"}.jpg`,
                        type: "image/jpeg",
                        blob,
                      })),
                      ...(c.space === undefined ? {} : { space: c.space }),
                    }),
                  )
                  watchCards.set(opened.id, c.printer)
                  return opened.id
                },
                closeCard: async (id) => {
                  watchCards.delete(id)
                  await Effect.runPromise(asks.value.close(id, "done"))
                },
                blob: putBlob,
                caught: (c) => {
                  emit(WatchCaught.make(c))
                },
                log: (words) => {
                  console.error(words)
                },
              })
            : null
        /** A printer's running job, looked at by the watcher; any other state ends its watch. */
        const watching = (e: Entry) => {
          if (watch === null) {
            return
          }
          const v = view(e)
          const job = jobs.get(v.id)
          if (
            job !== undefined &&
            job.endedAt === null &&
            (v.state === "RUNNING" || v.state === "PAUSE")
          ) {
            watch.look({
              id: v.id,
              name: v.name,
              model: v.model,
              ...(e.printer.watchNote === undefined ? {} : { note: e.printer.watchNote }),
              state: v.state,
              file: v.file ?? job.file,
              layer: v.layer,
              layers: v.layers,
              job: job.id,
              ...(job.space === undefined ? {} : { space: job.space }),
              skipped: skippedOf(e.link.raw),
            })
          } else {
            watch.ended(v.id)
          }
        }

        const mind = (e: Entry) => {
          const s = starts.get(e.printer.id)
          s?.look()
          if (s?.done === true) {
            starts.delete(e.printer.id)
          }
        }

        /** All of a printer's work, on each of its reports and connection changes (a full report is asked
         * for after 30 s of quiet, and a down printer's redials notify too), and at its deadlines. */
        const react = (e: Entry) => {
          const { id } = e.printer
          looked()
          guard(e, "reports", step)
          guard(e, "start", mind)
          guard(e, "heat hold", keep)
          guard(e, "light", keepLight)
          guard(e, "watch", watching)
          guard(e, "camera reach", (x) => {
            x.reach.tick()
          })
          if (e.link.online()) {
            downSince.delete(id)
          } else if (!downSince.has(id)) {
            const now = Date.now()
            downSince.set(id, now)
            // Offline only counts after GONE_MS, which no report marks.
            wakeAt(e, now + GONE_MS + 1000)
          }
          void (async () => {
            try {
              await rehome()
            } catch (error) {
              rehomeProblem = error instanceof Error ? error.message : String(error)
              console.error(`rehome: ${String(error)}`)
            }
          })()
          beat()
        }
        const add = (printer: Printer) => {
          const link = new Link(printer.id, SIM ? simDial : mqttDial, COMMANDS)
          const camera = new Camera(printer.id, SIM ? simEye : eyeFor(printer.model), printer.model)
          const reach = new Reach({
            printer: printer.id,
            name: () => e.printer.name,
            host: () => readConnection(printer.id).host,
            port: RTSPS_MODELS.has(printer.model) ? RTSPS_PORT : 6000,
            online: () => link.online(),
            began: (b) => {
              console.error(
                `${b.printer}: camera unreachable for ${Math.round(b.forMs / 1000)} s with status up (${b.error}); recorded printers.camera_unreachable`,
              )
              emit(
                CameraUnreachable.make({
                  printer: b.printer,
                  name: b.name,
                  ip: b.ip,
                  port: b.port,
                  error: b.error,
                  since: b.since,
                  forMs: b.forMs,
                  failures: b.failures,
                  process: b.diagnosis.process,
                  probes: b.diagnosis.probes,
                  log: [...b.diagnosis.log],
                }),
              )
            },
            ended: (x) => {
              console.error(
                `${x.printer}: camera unreachable episode ended after ${Math.round(x.forMs / 1000)} s: ${x.reason}`,
              )
              emit(CameraUnreachableEnded.make({ ...x }))
            },
          })
          camera.watch((problem) => {
            reach.saw(problem)
          })
          const e: Entry = { printer, link, camera, reach }
          entries.push(e)
          // Its recording from before a restart carries on, now that it has a camera.
          recorders.adopt(printer.id)
          link.subscribe(() => {
            react(e)
          })
          return e
        }
        const drop = (id: string) => {
          const at = entries.findIndex((x) => x.printer.id === id)
          const e = entries[at]
          if (!e) {
            return
          }
          entries.splice(at, 1)
          clearTimeout(wakes.get(id)?.timer)
          wakes.delete(id)
          holds.delete(id)
          starts.get(id)?.giveUp()
          starts.delete(id)
          seen.delete(id)
          told.delete(id)
          follows.delete(id)
          darks.delete(id)
          downSince.delete(id)
          broken.delete(id)
          e.reach.close()
          e.camera.stop()
          e.link.close()
          beat()
        }
        for (const printer of PRINTERS) {
          add(printer)
        }
        // periodic: the heartbeat, every BEAT_MS whatever the printers do
        const beater = setInterval(beat, BEAT_MS)
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            clearInterval(beater)
            for (const w of wakes.values()) {
              clearTimeout(w.timer)
            }
            for (const e of entries) {
              e.camera.stop()
              e.link.close()
            }
          }),
        )
        return {
          entries,
          view,
          card: SIM ? simCard : ftpsCard,
          holds,
          doneAt: (v: View) => {
            const job = jobs.get(v.id)
            return job?.outcome === "finished" && job.file === v.file ? job.endedAt : null
          },
          emit,
          jobs,
          sent,
          recorders,
          starts,
          sending: new Map<string, Sending>(),
          add: (printer) => {
            add(printer)
          },
          drop,
          watch,
        }
      }),
    )
}

// ── Tools ──

const attempt = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({
    try: f,
    catch: (error) => (error instanceof Error ? error : new Error(String(error))),
  })

/** A printer by its id or its name, in any case. */
const find = (printers: typeof Printers.Service, name: string) => {
  const wanted = name.trim().toLowerCase()
  const e = printers.entries.find(
    (x) => x.printer.id === wanted || x.printer.name.toLowerCase() === wanted,
  )
  if (!e) {
    const known = printers.entries.map((x) => x.printer.name).join(", ")
    return Effect.fail(new Error(`No printer ${name} (${known || "none set up"})`))
  }
  return Effect.succeed(e)
}

/** What a refusal says: its reason and the printer's reply as it sent it, to quote. */
const refusal = (reply: Reply) =>
  `Refused${reply.reason === undefined ? "" : `: ${reply.reason}`}${reply.said === undefined ? "" : `. The printer answered: ${reply.said.slice(0, 800)}`}`

/** Sends, then waits for the printer's reports to show it. */
const sendAndConfirm = async (
  link: Link,
  request: Parameters<Link["send"]>[0],
  confirmed: (raw: Raw) => boolean,
  ms: number,
) => {
  const reply = await link.send(request)
  if (reply && !reply.ok) {
    throw new Error(refusal(reply))
  }
  if (await link.waitFor(confirmed, ms)) {
    return
  }
  if (!reply) {
    throw new Error("No answer")
  }
}

const stateOf = (raw: Raw) => (typeof raw.gcode_state === "string" ? raw.gcode_state : "")

const which = Schema.Struct({ printer: Schema.String })

const status = tool(
  "status",
  {
    description:
      "Every printer, or one: state, progress, time left, layer, temperatures, the AMS slots and errors. sendable: whether print may send to it now (only a job on it, PREPARE, RUNNING or PAUSE, or a start on its way holds it, said in `busy`). A FAILED or FINISH state and the error codes beside it are the last job's (`lastJob` says so): sendable, never a reason to hold a print or ask for the error to be cleared first.",
    readOnly: true,
    input: Schema.Struct({ printer: Schema.optionalKey(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* reading() {
      const printers = yield* Printers
      const chosen =
        input.printer === undefined ? printers.entries : [yield* find(printers, input.printer)]
      return {
        asOf: Date.now(),
        printers: chosen.map((e) => {
          const v = printers.view(e)
          const busy = v.online ? alreadyGoing(printers, e) : null
          return busy === null ? v : { ...v, sendable: false, busy }
        }),
      }
    }),
)

const board = tool(
  "board",
  {
    description: "Every printer at a glance: its line and its filament slots.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* drawing() {
      const printers = yield* Printers
      return {
        printers: printers.entries.map((e) => {
          const v = printers.view(e)
          return lineOf(v, printers.doneAt(v))
        }),
      }
    }),
)

/** Turns the camera's plate marker check on or off; what the printer reports after. */
const setPlateMarker = (e: Entry, on: boolean) =>
  Effect.gen(function* marking() {
    const { link } = e
    const now = plateMarkerOf(link.raw)
    if (now === undefined) {
      return yield* Effect.fail(new Error(`${e.printer.name} has no plate marker check`))
    }
    if (now !== on) {
      yield* attempt(async () => {
        await sendAndConfirm(
          link,
          xcamControl(link.nextSeq(), "buildplate_marker_detector", on),
          (r) => plateMarkerOf(r) === on,
          10_000,
        )
      })
    }
    return plateMarkerOf(link.raw)
  })

/** Resumes a paused job and waits for the printer to run it: what the resume tool sends. */
const resumeJob = async (e: Entry) => {
  await sendAndConfirm(
    e.link,
    jobControl(e.link.nextSeq(), "resume"),
    (r) => stateOf(r) === "RUNNING",
    15_000,
  )
}

const options = tool(
  "options",
  {
    description:
      "A printer's settings: plateMarker turns the camera's check for the plate's marker on or off (the check that pauses a job on 05008062, plate marker not detected). It lasts until changed; status shows it as plateMarker.",
    input: Schema.Struct({ printer: Schema.String, plateMarker: Schema.Boolean }),
  },
  (input) =>
    Effect.gen(function* setting() {
      const printers = yield* Printers
      const e = yield* commandable(printers, input.printer)
      yield* setPlateMarker(e, input.plateMarker)
      return printers.view(e)
    }),
)

const control = (action: "pause" | "resume" | "stop", description: string) =>
  tool(
    action,
    {
      description,
      input:
        action === "resume"
          ? Schema.Struct({
              printer: Schema.String,
              plateMarker: Schema.optionalKey(Schema.Boolean),
            })
          : which,
    },
    (input: { readonly printer: string; readonly plateMarker?: boolean }) =>
      Effect.gen(function* controlling() {
        const printers = yield* Printers
        const e = yield* find(printers, input.printer)
        const { link } = e
        if (!link.online()) {
          return yield* Effect.fail(new Error(`${e.printer.name} is offline`))
        }
        const start = printers.starts.get(e.printer.id)
        if (action === "stop" && start?.recovering === true) {
          // Its plate would go again: given up, and a start already sent is waited for, to be stopped.
          const { sent } = start
          start.giveUp()
          const on = (r: Raw) => isActive(stateOf(r))
          if (sent) {
            yield* attempt(async () => await link.waitFor(on, 15_000))
          }
          if (!on(link.raw)) {
            return printers.view(e)
          }
        }
        const state = stateOf(link.raw)
        if (!isActive(state)) {
          return yield* Effect.fail(new Error(`${e.printer.name} isn't printing`))
        }
        if (action === "resume" && state !== "PAUSE") {
          return yield* Effect.fail(new Error(`${e.printer.name} isn't paused`))
        }
        if (action === "pause" && state === "PAUSE") {
          return yield* Effect.fail(new Error(`${e.printer.name} is already paused`))
        }
        if (input.plateMarker !== undefined) {
          yield* setPlateMarker(e, input.plateMarker)
        }
        const confirmed = {
          pause: (r: Raw) => stateOf(r) === "PAUSE",
          resume: (r: Raw) => stateOf(r) === "RUNNING",
          stop: (r: Raw) => !isActive(stateOf(r)),
        }[action]
        yield* attempt(async () => {
          if (action === "resume") {
            await resumeJob(e)
            return
          }
          await sendAndConfirm(link, jobControl(link.nextSeq(), action), confirmed, 15_000)
        })
        return printers.view(e)
      }),
  )

const pause = control("pause", "Pause a printer's job.")
const resume = control(
  "resume",
  "Resume a paused job. plateMarker: false first turns off the plate marker check (as options does), for a job paused on 05008062.",
)
const stop = control("stop", "Stop a printer's job. It can't be resumed.")

/** The watcher's open cards, by item: which printer each is about. */
const watchCards = new Map<string, string>()

/** A JPEG in the core's blobs (as the asks' attachments take it): its key. */
const putBlob = async (jpeg: Uint8Array) => {
  const url = new URL("/blobs", process.env.SWITCH_URL ?? "http://127.0.0.1:4871")
  if (process.env.SWITCH_TOKEN !== undefined) {
    url.searchParams.set("token", process.env.SWITCH_TOKEN)
  }
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "image/jpeg" },
    body: jpeg,
    signal: AbortSignal.timeout(60_000),
  })
  const said: unknown = await res.json().catch(() => ({}))
  const hash = field(said, "hash")
  if (!res.ok || typeof hash !== "string") {
    const error = field(said, "error")
    throw new Error(`blob put: ${typeof error === "string" ? error : String(res.status)}`)
  }
  return `sha256:${hash}`
}

/** The objects on the plate a printer runs, from the copy sent to it (work/send), or null when none is kept. */
const plateOf = async (file: string): Promise<PlateObjects | null> => {
  const sent = path.join(WORK, "send", `${file}.gcode.3mf`)
  if (!existsSync(sent)) {
    return null
  }
  return decodePlate(await libraryJson(["objects", sent], 60_000))
}

/** Skips `ids` on top of what's already skipped, and waits for the printer to show it. */
const skipOn = async (e: Entry, ids: readonly number[]) => {
  const { link } = e
  const all = [...new Set([...skippedOf(link.raw), ...ids])]
  await sendAndConfirm(
    link,
    skipObjects(link.nextSeq(), all),
    (r) => all.every((id) => skippedOf(r).includes(id)),
    15_000,
  )
  const now = skippedOf(link.raw)
  const missing = all.filter((id) => !now.includes(id))
  if (missing.length > 0) {
    throw new Error(
      `${e.printer.name} took the skip but doesn't show it yet (skipped: ${now.join(", ") || "none"})`,
    )
  }
  return now
}

const skip = tool(
  "skip",
  {
    description:
      "Skip objects on a printing plate: the printer stops printing them and goes on with the rest (a failed one, spaghetti). objects: each an object's number on the plate (1, 2...), its id, or its name (or a part only it has); without objects, it answers the plate's objects (number, id, name, where on the bed as seen from the front, skipped or not) and skips nothing. Name the object you saw fail, by where it sits on the bed; never every object (stop does that). It can't be undone.",
    input: Schema.Struct({
      printer: Schema.String,
      objects: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
    }),
  },
  (input: { readonly printer: string; readonly objects?: readonly (string | number)[] }) =>
    Effect.gen(function* skipping() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const { link } = e
      if (!link.online()) {
        return yield* Effect.fail(new Error(`${e.printer.name} is offline`))
      }
      if (!isActive(stateOf(link.raw))) {
        return yield* Effect.fail(new Error(`${e.printer.name} isn't printing`))
      }
      const file = typeof link.raw.subtask_name === "string" ? link.raw.subtask_name : ""
      const plate = yield* attempt(async () => {
        const read = await plateOf(file)
        return read
      })
      if (plate === null) {
        return yield* Effect.fail(
          new Error(
            `${e.printer.name}'s job (${file || "unnamed"}) wasn't sent from here, so its objects aren't known`,
          ),
        )
      }
      if (!plate.labels || plate.objects.length < 2) {
        return yield* Effect.fail(
          new Error(
            `${file} has ${plate.objects.length < 2 ? "one object" : "no object labels"}, so nothing on it can be skipped; stop ends the whole job`,
          ),
        )
      }
      const before = skippedOf(link.raw)
      if (input.objects === undefined || input.objects.length === 0) {
        return `${e.printer.name}, ${file}:\n${listOf(plate.objects, before)}`
      }
      const chosen = yield* Effect.try({
        try: () => pick(plate.objects, input.objects ?? []),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      // The printer takes the whole list each time: what's already skipped, and these.
      const ids = [...new Set([...before, ...chosen.map((o) => o.id)])]
      if (plate.objects.every((o) => ids.includes(o.id))) {
        return yield* Effect.fail(
          new Error("That would skip every object on the plate; stop ends the job instead"),
        )
      }
      const now = yield* attempt(async () => await skipOn(e, ids))
      return `${e.printer.name} skips ${chosen.map((o) => `${o.name}${o.where === undefined ? "" : ` (${o.where})`}`).join(", ")} and goes on with the rest:\n${listOf(plate.objects, now)}`
    }),
)

const watchTool = tool(
  "watch",
  {
    description:
      "The print watcher: while a print runs it looks at the camera every few minutes (a cheap vision model, a stronger judge when that sees something off, a second opinion when the judge is sure) and on a failure the judge is sure of and the second opinion agrees with, or the judge is sure of twice running, skips the failed object, or pauses the job and puts up one urgent card with the frames. This answers its frames, checks, judged frames, catches and dollars per day and printer (days back, default 1), and its last verdicts (recent, default 10; a printer's only with printer). Every verdict is kept with its frames in watch/ to review a false alarm or a miss.",
    readOnly: true,
    input: Schema.Struct({
      printer: Schema.optionalKey(Schema.String),
      days: Schema.optionalKey(Schema.Finite),
      recent: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* watching() {
      const printers = yield* Printers
      if (printers.watch === null) {
        return yield* Effect.fail(new Error("The watcher is off: no host answers models here"))
      }
      const id =
        input.printer === undefined ? undefined : (yield* find(printers, input.printer)).printer.id
      const since = new Date(Date.now() - (input.days ?? 1) * 86_400_000).toLocaleDateString(
        "en-CA",
      )
      const days = [...printers.watch.ledger]
        .filter(([key, l]) => l.day >= since && (id === undefined || key.endsWith(` ${id}`)))
        .map(([key, l]) => ({ printer: key.split(" ")[1], ...l, cost: Number(l.cost.toFixed(4)) }))
      const recent = verdicts()
        .filter((v) => id === undefined || v.printer === id)
        .slice(-(input.recent ?? 10))
      return {
        mode: WATCH_MODE,
        everyMinutes: WATCH_MS / 60_000,
        screen: SCREEN,
        judge: JUDGE,
        second: SECOND,
        days,
        recent,
      }
    }),
)

const watchAnswer = tool(
  "watch_answer",
  {
    description: "The watcher's card answered: Resume or Stop the printer it paused.",
    appOnly: true,
    input: Schema.Struct({
      item: Schema.String,
      status: Schema.String,
      answer: Schema.optionalKey(Schema.Unknown),
    }),
  },
  (input) =>
    Effect.gen(function* answering() {
      const printers = yield* Printers
      const id = watchCards.get(input.item)
      watchCards.delete(input.item)
      const said = JSON.stringify(input.answer ?? "").toLowerCase()
      let action: "resume" | "stop" | null = null
      if (said.includes("resume")) {
        action = "resume"
      } else if (said.includes("stop")) {
        action = "stop"
      }
      if (id === undefined || action === null || input.status !== "answered") {
        return { done: false }
      }
      const e = yield* find(printers, id)
      const { link } = e
      if (stateOf(link.raw) !== "PAUSE") {
        return { done: false, state: stateOf(link.raw) }
      }
      yield* attempt(async () => {
        await sendAndConfirm(
          link,
          jobControl(link.nextSeq(), action),
          action === "resume" ? (r) => stateOf(r) === "RUNNING" : (r) => !isActive(stateOf(r)),
          15_000,
        )
      })
      return { done: true, action, printer: e.printer.name }
    }),
)

const setFilament = tool(
  "set_filament",
  {
    description:
      'Set what an AMS slot (A1-A4, HT1 for an AMS HT) or the external spool ("ext") holds: type (PLA, PETG, ASA, ABS, TPU, PA, PC, PLA-CF, PETG-CF, PVA...), color (RRGGBB) and brand (Generic when left out; Bambu, Polymaker...). Only tells the printer; it moves no filament.',
    input: Schema.Struct({
      printer: Schema.String,
      slot: Schema.String,
      type: Schema.String,
      color: Schema.String,
      brand: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* setting() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const { link } = e
      if (!link.online()) {
        return yield* Effect.fail(new Error(`${e.printer.name} is offline`))
      }
      const color = input.color.replace(/^#/u, "").toUpperCase()
      if (!/^[0-9A-F]{6}$/u.test(color)) {
        return yield* Effect.fail(new Error(`Color ${input.color} isn't RRGGBB`))
      }
      const preset = presetFor(input.type, input.brand)
      if (!preset) {
        return yield* Effect.fail(new Error(`No ${input.brand ?? "Generic"} ${input.type} preset`))
      }
      const v = printers.view(e)
      const slotName = input.slot.trim().toUpperCase()
      const ext = slotName === "EXT" || slotName === "EXTERNAL"
      const slot = v.slots.find((s) => s.slot === slotName)
      if (!ext && !slot) {
        const has = v.slots.map((s) => s.slot).join(", ")
        return yield* Effect.fail(
          new Error(
            `${e.printer.name} has no slot ${input.slot}${has ? ` (${has}, ext)` : " (ext)"}`,
          ),
        )
      }
      if (slot?.rfid === true) {
        return yield* Effect.fail(new Error(`${slotName} holds a Bambu spool; its tag sets it`))
      }
      const where = slot
        ? { ams: Math.floor(slot.tray / 4), tray: slot.tray % 4 }
        : { ams: 255, tray: 254 }
      const shows = (r: Raw) => {
        const after = viewOf(e.printer, r, true, new Map(), Date.now())
        const got = slot ? after.slots.find((s) => s.slot === slotName) : after.spool
        return got?.type === preset.type && got.color === color
      }
      yield* attempt(async () => {
        await sendAndConfirm(
          link,
          filamentSetting(link.nextSeq(), where, preset, color),
          shows,
          8000,
        )
      })
      return printers.view(e)
    }),
)

const stock = tool(
  "stock",
  {
    description:
      "The filaments on hand, which a slot's swap on the printers' widgets offers first: each a type (PLA, PETG...) and a color (RRGGBB). Replaces the list; without filaments, answers it.",
    input: Schema.Struct({
      filaments: Schema.optionalKey(
        Schema.Array(Schema.Struct({ type: Schema.String, color: Schema.String })),
      ),
    }),
  },
  (input) =>
    Effect.gen(function* stocking() {
      if (input.filaments === undefined) {
        return { filaments: readStock() }
      }
      const filaments = input.filaments.map((f) => ({
        type: f.type.trim().toUpperCase(),
        color: f.color.replace(/^#/u, "").toUpperCase(),
      }))
      const bad = filaments.find((f) => !/^[0-9A-F]{6}$/u.test(f.color) || f.type === "")
      if (bad) {
        return yield* Effect.fail(new Error(`${bad.type} ${bad.color}: a type and an RRGGBB color`))
      }
      yield* Effect.try({
        try: () => {
          writeStock(filaments)
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      return { filaments }
    }),
)

const files = tool(
  "files",
  {
    description: "The files on a printer's card (plates sent to it, timelapses aside).",
    readOnly: true,
    input: which,
  },
  (input) =>
    Effect.gen(function* listing() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const all = yield* attempt(async () => await printers.card.list(e.printer.id))
      return { printer: e.printer.id, files: all.toSorted((a, b) => (b.at ?? 0) - (a.at ?? 0)) }
    }),
)

/** A frame older than this isn't live: a widget asking for a `fresh` one gets none. */
const FRESH_MS = 5000

const camera = tool(
  "camera",
  {
    description:
      "A printer's camera, now. fresh: only a frame from the last few seconds, else no picture (data empty).",
    readOnly: true,
    input: Schema.Struct({
      printer: Schema.String,
      fresh: Schema.optionalKey(Schema.Boolean),
      /**
       * A feed's call for its picture alone (the core's `?as=picture`, which names the frame it
       * has, "" for none): the frame once, in the data only, and none when it's the one it has.
       * Every frame crossed its host's link twice in base64, a new one or not: 96% of the mini's
       * link, 1.3 MB/s, with turns' asks waiting behind it (Dec 16).
       */
      have: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* looking() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const frame = yield* attempt(async () => await e.camera.frame())
      if (
        input.fresh === true &&
        (!frame || frame.source !== "live" || Date.now() - frame.at > FRESH_MS)
      ) {
        return { printer: e.printer.id, mimeType: "image/jpeg", data: "" }
      }
      if (!frame) {
        return yield* Effect.fail(new Error(e.camera.problem || "No picture"))
      }
      const about = {
        printer: e.printer.id,
        at: frame.at,
        source: frame.source,
        mimeType: "image/jpeg",
      }
      if (input.have !== undefined) {
        const data = input.have === String(frame.at) ? "" : frame.jpeg.toString("base64")
        return answer({ ...about, data }, [{ type: "text", text: e.printer.id }])
      }
      const data = frame.jpeg.toString("base64")
      return answer({ ...about, data }, [{ type: "image", data, mimeType: "image/jpeg" }])
    }),
)

// ── Printing ──

const loadedFields = Schema.Struct({
  tray_info_idx: Schema.String,
  tray_type: Schema.String,
  tray_color: Schema.String,
  nozzle_temp_min: Schema.Finite,
  nozzle_temp_max: Schema.Finite,
})
const wire = Schema.Union([
  Schema.String,
  Schema.Finite,
  Schema.Boolean,
  Schema.Array(Schema.Unknown),
])
const planned = Schema.Struct({
  printer: Schema.String,
  check: Schema.Array(Schema.String),
  errors: Schema.Finite,
  trapped: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  trapped_picture: Schema.optionalKey(Schema.NullOr(Schema.String)),
  burden: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  setting: Schema.NullOr(
    Schema.Struct({
      ams_id: Schema.Finite,
      tray_id: Schema.Finite,
      where: Schema.String,
      fields: loadedFields,
      tray: Schema.NullOr(Schema.Finite),
    }),
  ),
  plan: Schema.String,
  notes: Schema.Array(Schema.String),
  purge: Schema.Boolean,
  signature: Schema.Unknown,
  send: Schema.String,
  payload: Schema.Struct({
    print: Schema.StructWithRest(Schema.Struct({ command: Schema.String }), [
      Schema.Record(Schema.String, wire),
    ]),
  }),
})
const decodePlan = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([Schema.Struct({ error: Schema.String }), planned])),
)
type Planned = typeof planned.Type

/**
 * The check's trapped-support warning, loud at the top of print's answer (Dec 10: support sealed in a
 * figure's legs). Never a refusal: the heuristic leans sensitive, so it's for the agent and the user to look before
 * the start, with the picture of each spot.
 */
const trappedOf = (p: Planned) => ({
  ...(p.trapped !== undefined && p.trapped.length > 0
    ? {
        warning: `TRAPPED SUPPORT: ${p.trapped.length} spot(s) of support the part may enclose. Look at the picture (${p.trapped_picture ?? "not drawn"}) and the supports in 3D before starting, and put the picture at the top of the print card.`,
        trapped: { spots: p.trapped, picture: p.trapped_picture ?? null },
      }
    : {}),
  // How much support sits out of a hand's reach (rooms, behind windows): always given when the plate has support, so a
  // card that offers the plate can say it; the check's HEAVY SUPPORT REMOVAL line is the warning (never a refusal).
  ...(p.burden !== undefined && Object.keys(p.burden).length > 0
    ? { support_burden: p.burden }
    : {}),
})

/** The library's print planning: the CLI's `bambu print` up to the send (lib/bambu.py plan). */
const planPrint = async (request: Record<string, unknown>): Promise<Planned> => {
  const said = decodePlan(await libraryJson(["plan"], 5 * 60_000, JSON.stringify(request)))
  if ("error" in said) {
    throw new Error(said.error)
  }
  return said
}

const text = (x: unknown) => (typeof x === "string" ? x : undefined)

/** Whether the printer reports what a loaded setting set: that type and color there (the CLI's loaded_took). */
const loadedTook = (raw: Raw, setting: NonNullable<Planned["setting"]>) => {
  const want = setting.fields
  const vt: Record<string, unknown> =
    typeof raw.vt_tray === "object" && raw.vt_tray !== null ? { ...raw.vt_tray } : {}
  const slot = slotsOf(raw).find((x) => x.tray === setting.tray)
  const type = setting.tray === null ? text(vt.tray_type) : slot?.type
  const color = setting.tray === null ? text(vt.tray_color)?.slice(0, 6).toUpperCase() : slot?.color
  return (
    type !== undefined &&
    type !== "" &&
    (want.tray_type.split(";")[0] ?? "").toUpperCase() === type.toUpperCase() &&
    color === want.tray_color.slice(0, 6)
  )
}

/** Sends a command and checks its reply, when one came. */
const sendChecked = async (link: Link, request: Parameters<Link["send"]>[0]) => {
  const reply = await link.send(request)
  if (reply && !reply.ok) {
    throw new RefusedError(refusal(reply))
  }
}

/** How long a sent job may take to show on the printer. */
const SHOW_MS = 240_000

/**
 * The slice's one filament was just put on: the printer is told so, from the slice, and must report
 * it within 15 s (the CLI's print --loaded). What it set, as a note.
 */
const putLoaded = async (e: Entry, setting: NonNullable<Planned["setting"]>) => {
  const { link } = e
  const what = `${setting.fields.tray_type} #${setting.fields.tray_color.slice(0, 6)}`
  await link.send(
    fromLibrary(link.nextSeq(), "print", {
      command: "ams_filament_setting",
      ams_id: setting.ams_id,
      tray_id: setting.tray_id,
      ...setting.fields,
    }),
  )
  if (!(await link.waitFor((r) => loadedTook(r, setting), 15_000))) {
    throw new Error(
      `not sending to ${e.printer.name}: it didn't report its ${setting.where} as ${what} within 15 s of being set; check it with status`,
    )
  }
  return `loaded: set ${e.printer.name}'s ${setting.where} to ${what}, what's on it now`
}

/**
 * Uploads the plate and starts it with the library's project_file: an H2 or P2S into its internal
 * storage over the :6000 tunnel, started from brtc://emmc/; any other to its card over FTPS (skipped
 * when a same-size copy is there already, as the CLI's upload), started from ftp:///. What was sent is kept, for its job's light.
 * `ready` is called once it's up, right before the start command: when it throws, no start is sent.
 */
const sendPlate = async (
  printers: typeof Printers.Service,
  e: Entry,
  plate: {
    readonly file: string
    readonly send: string
    readonly payload: Planned["payload"]
    readonly light: boolean
    readonly space: string | null
  },
  progress?: (bytes: number) => void,
  ready?: () => void,
) => {
  const { link } = e
  const route = plateRoute(link.raw, plate.file)
  if (route.via === "tunnel") {
    await tunnelUpload(readConnection(e.printer.id), plate.send, plate.file)
  } else {
    const { size } = statSync(plate.send)
    const there = await printers.card.list(e.printer.id)
    if (there.some((f) => f.name === plate.file && f.size === size)) {
      progress?.(size)
    } else {
      await printers.card.upload(e.printer.id, plate.send, plate.file, progress)
    }
  }
  ready?.()
  printers.sent.set(e.printer.id, {
    file: plate.file,
    at: Date.now(),
    light: plate.light,
    space: plate.space,
  })
  await sendChecked(
    link,
    fromLibrary(link.nextSeq(), "print", { ...plate.payload.print, url: route.url }),
  )
}

/**
 * Whether a job sent shows on the printer within SHOW_MS. A fault it shows instead (FAILED with a
 * new code, a new print_error) throws with the printer's own words, to quote; `before` is the codes
 * it had before the send, the last job's.
 */
const showsJob = async (
  printers: typeof Printers.Service,
  e: Entry,
  before: ReadonlySet<string>,
) => {
  const { link } = e
  const shown = await link.waitFor(
    (r) => isActive(stateOf(r)) || faultAfterSend(before, r) !== null,
    SHOW_MS,
  )
  const fault = faultAfterSend(before, link.raw)
  if (fault !== null) {
    const v = printers.view(e)
    const said = v.errors
      .filter((x) => fault.includes(x.code))
      .map((x) => (x.text === undefined ? x.code : `${x.code} "${x.text}"`))
      .join(", ")
    throw new RefusedError(
      `${e.printer.name} didn't take the print: right after it was sent it reports ${v.state}, ${said} (print_error ${JSON.stringify(link.raw.print_error ?? 0)}, hms ${JSON.stringify(link.raw.hms ?? [])})`,
    )
  }
  return shown
}

/** Where a printer stands, for a note: its state and its error codes. */
const standing = (v: View) =>
  `${v.state}${v.errors.length === 0 ? "" : `, ${v.errors.map((x) => (x.text === undefined ? x.code : `${x.code} "${x.text}"`)).join(", ")}`}`

/**
 * Why a start to this printer isn't sent, when one is on its way or it's printing: a start sent
 * again after the first call was cut off learns from the printer whether that one went.
 */
const alreadyGoing = (printers: typeof Printers.Service, e: Entry): string | null => {
  const { id } = e.printer
  const start = printers.starts.get(id)
  return busyWhy(printers.view(e), printers.sending.get(id), start?.holding === true, Date.now())
}

const statesOf = (printers: typeof Printers.Service) =>
  Object.fromEntries(
    printers.entries.map((x) => [
      x.printer.id,
      { state: x.link.online() ? x.link.raw : "offline", model: x.printer.model },
    ]),
  )

/** print's input as the library's plan takes it. */
const printRequest = (
  input: {
    readonly slots?: readonly string[]
    readonly force?: boolean
    readonly quickStart?: boolean
    readonly dryRun?: boolean
    readonly level?: boolean
    readonly vibration?: boolean
  },
  file: string,
) => ({
  file,
  slots: input.slots ?? [],
  force: input.force ?? false,
  quick_start: input.quickStart ?? false,
  dry_run: input.dryRun ?? false,
  level: input.level ?? true,
  vibration: input.vibration ?? false,
  last: lastSpools(),
})

/** The print's timelapse, started; a note when it says something, or couldn't start. */
const startTimelapse = (
  printers: typeof Printers.Service,
  e: Entry,
  name: string,
  interval: number,
) =>
  Effect.promise(async () => {
    try {
      const rec = await printers.recorders.start(e.printer.id, name, interval)
      return rec.note === undefined ? [] : [rec.note]
    } catch (error) {
      return [
        `timelapse: couldn't start a recording for ${e.printer.name} (${String(error)}); the print itself was sent`,
      ]
    }
  })

/** How long print follows its start in all (upload included) before it answers. */
const START_BUDGET_MS = 120_000
/** How long print waits on the upload and the job showing before it answers with how far it got. */
const ANSWER_MS = 60_000

interface Plate {
  readonly file: string
  readonly send: string
  readonly payload: Planned["payload"]
  readonly light: boolean
  readonly space: string | null
  /** The timelapse's seconds per frame, or null for none. */
  readonly interval: number | null
}

/** A start's watch on the printer, replacing any it had: recovers it on its own, once each. */
const watchStart = (printers: typeof Printers.Service, e: Entry, plate: Plate) => {
  const { link } = e
  const hands: Hands = {
    raw: () => link.raw,
    online: () => link.online(),
    now: () => Date.now(),
    stop: async () => {
      await sendAndConfirm(
        link,
        jobControl(link.nextSeq(), "stop"),
        (r) => !isActive(stateOf(r)),
        30_000,
      )
    },
    again: async (ready) => {
      const before = new Set<string>()
      await sendPlate(printers, e, plate, undefined, () => {
        ready()
        for (const code of codesOf(link.raw)) {
          before.add(code)
        }
      })
      if (!(await showsJob(printers, e, before))) {
        throw new Error(
          `${e.printer.name} didn't show the job sent again; it reports ${standing(printers.view(e))}`,
        )
      }
    },
    resume: async () => {
      if (plateMarkerOf(link.raw) === true) {
        await Effect.runPromise(setPlateMarker(e, false))
      }
      await sendAndConfirm(
        link,
        jobControl(link.nextSeq(), "resume"),
        (r) => stateOf(r) === "RUNNING",
        15_000,
      )
    },
    recovered: (r) => {
      console.error(`${e.printer.id}: ${r.action} its start after ${r.code}`)
      printers.emit(
        JobRecovered.make({
          printer: e.printer.id,
          name: e.printer.name,
          file: plateStem(plate.file),
          code: r.code,
          action: r.action,
        }),
      )
      // Not waited for: the first recording is encoded before this one starts.
      if (r.action === "restarted" && plate.interval !== null) {
        void Effect.runPromise(startTimelapse(printers, e, plate.file, plate.interval))
      }
    },
    unrecovered: (problem) => {
      const reason = `${e.printer.name}: ${plate.file} isn't printing: ${problem}`
      console.error(reason)
      printers.emit(
        StartFailed.make({
          printer: e.printer.id,
          name: e.printer.name,
          file: plateStem(plate.file),
          reason,
          ...(plate.space === null ? {} : { space: plate.space }),
        }),
      )
    },
    until: async (test, ms) => await link.waitFor(test, ms),
    wait: async (ms) => {
      await Bun.sleep(ms)
    },
    note: (words) => {
      console.error(`${e.printer.id}: ${words}`)
    },
    file: plateStem(plate.file),
  }
  printers.starts.get(e.printer.id)?.replace()
  const watch = new Start(hands)
  printers.starts.set(e.printer.id, watch)
  watch.look()
  return watch
}

interface Watching {
  readonly outcome: "watching"
  readonly recoveries: StartResult["recoveries"]
}

/** The start's result, or where it's got to once `ms` pass (it goes on watching). */
const settledWithin = async (watch: Start, ms: number): Promise<StartResult | Watching> => {
  const late = Promise.withResolvers<Watching>()
  const timer = setTimeout(() => {
    late.resolve({ outcome: "watching", recoveries: [...watch.recoveries] })
  }, ms)
  try {
    return await Promise.race([watch.settled, late.promise])
  } finally {
    clearTimeout(timer)
  }
}

const print = tool(
  "print",
  {
    description:
      "Send a sliced plate (.gcode.3mf on this machine) to a printer, or \"auto\" (an idle printer with the plate's filament loaded), and start it: the pre-print check (it refuses on errors unless force; support the part encloses, which may not come out, is a loud warning at the top of the answer with a picture of each spot, never a refusal), the AMS plan, the nozzle check (each filament's nozzle must be the size it was sliced for, and hardened for CF or GF; on a printer with a hotend rack, the H2C, it picks such a hotend and tells the printer, and refuses when none is there, force or not), the full purge after a spool change (quickStart skips it), the upload, the start, a timelapse (timelapse false skips it; interval seconds, default 15), then follows the start toward its first layer (about 2 minutes at most in all; it answers within about a minute while the upload is still going, with its progress, and the upload and start go on by themselves, ending in printers.job_started or printers.start_failed; a second print for a printer with a start on its way, or already printing, is refused with where that one is, so one sent again after a cut-off call says whether the first went; FAILED or FINISH from the last job, and its old error codes, never hold a send: it goes, and a printer that refuses or faults on it answers with the printer's own words): a pause before anything prints on 0500809C (homing) is stopped and the plate sent again once the printer is through cancelling, on 05008062 (plate marker) resumed with the check off, once each, on its own (printers.job_recovered, or printers.start_failed when it couldn't); start says how it went (sending: still uploading or not shown yet; printing, paused, ended, unrecovered, or watching: it goes on recovering after answering). Only on a cleared bed, and only when the user wants it printed. Then set the answer's `watch` with autonomy_expect (its id, what, when and check as given, your space, and what to do next added to what) and end the turn: it wakes you once the first layers are down, with fresh frames to judge them by, and on a pause, error, stall, lost printer or dead camera, and the print's end; steady printing wakes nothing. Never follow a print with wait, status or camera. slots: the AMS slot per filament in order (A1, A3, HT1 for an AMS HT) or ext (an H2 mixes them: ext is the external spool of the extruder the slice maps that filament to); by default each filament takes the slot holding its type and color. loaded: the slice's one filament was just put on; that spool or slot is set from the slice first. light: keep the chamber light on through the job. level (default true), vibration: calibrations. dryRun runs the check and the plan and sends nothing.",
    input: Schema.Struct({
      printer: Schema.String,
      file: Schema.String,
      slots: Schema.optionalKey(Schema.Array(Schema.String)),
      level: Schema.optionalKey(Schema.Boolean),
      vibration: Schema.optionalKey(Schema.Boolean),
      dryRun: Schema.optionalKey(Schema.Boolean),
      loaded: Schema.optionalKey(Schema.Boolean),
      quickStart: Schema.optionalKey(Schema.Boolean),
      force: Schema.optionalKey(Schema.Boolean),
      timelapse: Schema.optionalKey(Schema.Boolean),
      interval: Schema.optionalKey(Schema.Finite),
      light: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* printing() {
      const began = Date.now()
      const printers = yield* Printers
      const caller = yield* Caller
      const file = path.resolve(input.file.replace(/^~\//u, `${homedir()}/`))
      const name = path.basename(file)
      const dryRun = input.dryRun ?? false
      const interval = input.interval ?? INTERVAL_S
      if (!name.endsWith(".gcode.3mf") || !existsSync(file)) {
        return yield* Effect.fail(new Error(`No plate at ${input.file}`))
      }
      if (interval < MIN_INTERVAL_S) {
        return yield* Effect.fail(new Error(`A timelapse interval is at least ${MIN_INTERVAL_S} s`))
      }
      const chosen =
        input.printer.trim().toLowerCase() === "auto"
          ? "auto"
          : (yield* find(printers, input.printer)).printer.id
      const states = () => statesOf(printers)
      const request = printRequest(input, file)
      const first = yield* attempt(
        async () =>
          await planPrint({
            ...request,
            printer: chosen,
            printers: states(),
            loaded: input.loaded ?? false,
            check: true,
          }),
      )
      const e = yield* find(printers, first.printer)
      const { link } = e
      if (dryRun) {
        return {
          ...trappedOf(first),
          printer: printers.view(e),
          job: null,
          plan: first.plan,
          notes: first.notes,
          check: first.check,
          purge: first.purge,
          payload: first.payload,
        }
      }
      if (!link.commands) {
        return yield* Effect.fail(new Error("Commands are off"))
      }
      if (!link.online()) {
        return yield* Effect.fail(new Error(`${e.printer.name} is offline`))
      }
      const busy = alreadyGoing(printers, e)
      if (busy !== null) {
        return yield* Effect.fail(new Error(busy))
      }
      const notes = [...first.notes]
      let plan = first
      const { setting } = first
      if (setting) {
        notes.push(yield* attempt(async () => await putLoaded(e, setting)))
        plan = yield* attempt(
          async () =>
            await planPrint({
              ...request,
              printer: e.printer.id,
              printers: states(),
              loaded: false,
              check: false,
            }),
        )
        notes.push(...plan.notes)
      }
      const { send, payload, signature } = plan
      if (send !== file) {
        notes.push(
          `${e.printer.name}: the spool changed since its last print (or isn't known), so this print runs the full 100 mm purge (skip with quickStart)`,
        )
      }
      const { id } = e.printer
      const plate = {
        file: name,
        send,
        payload,
        light: input.light ?? false,
        space: caller.space,
        interval: input.timelapse === false ? null : interval,
      }
      const watch = watchFor(id, e.printer.name, plateStem(name))
      const sending: Sending = {
        file: name,
        total: statSync(send).size,
        since: Date.now(),
        stage: "uploading",
        bytes: 0,
      }
      printers.sending.set(id, sending)
      // The upload, the start and its watch go on past the answer: a plate over weak Wi-Fi takes minutes.
      const before = new Set(codesOf(link.raw))
      const run = (async () => {
        try {
          await sendPlate(printers, e, plate, (bytes) => {
            sending.bytes = bytes
          })
          keepSpool(id, signature)
          sending.stage = "starting"
          const later: string[] = []
          if (plate.interval !== null) {
            later.push(
              ...(await Effect.runPromise(startTimelapse(printers, e, name, plate.interval))),
            )
          }
          if (!(await showsJob(printers, e, before))) {
            later.push(
              `${e.printer.name} doesn't show the job yet; it reports ${standing(printers.view(e))}`,
            )
          }
          return { watch: watchStart(printers, e, plate), later }
        } finally {
          if (printers.sending.get(id) === sending) {
            printers.sending.delete(id)
          }
        }
      })()
      const sent = yield* attempt(async () => await within(run, ANSWER_MS))
      if (sent === null) {
        void (async () => {
          try {
            await run
          } catch (error) {
            const reason = `${e.printer.name}: ${name} didn't start: ${error instanceof Error ? error.message : String(error)}`
            console.error(reason)
            printers.emit(
              StartFailed.make({
                printer: id,
                name: e.printer.name,
                file: plateStem(name),
                reason,
                ...(caller.space === null ? {} : { space: caller.space }),
              }),
            )
          }
        })()
        notes.push(
          `still going after ${ANSWER_MS / 1000} s, ${progressOf(sending, Date.now())}; it starts on its own once it's up (printers.job_started), or fails as printers.start_failed. Don't send it again.`,
        )
        return {
          ...trappedOf(first),
          printer: printers.view(e),
          job: null,
          start: { outcome: "sending" as const, progress: progressOf(sending, Date.now()) },
          plan: plan.plan,
          notes,
          watch,
          check: first.check,
          purge: plan.purge,
        }
      }
      notes.push(...sent.later)
      const left = Math.max(0, began + START_BUDGET_MS - Date.now())
      const start = yield* attempt(async () => await settledWithin(sent.watch, left))
      if (start.outcome === "watching") {
        notes.push(
          `${e.printer.name} hasn't reached its first layer yet; its start is still watched and recovered on its own (once each: 0500809C homing restarts it, 05008062 plate marker resumes it), as printers.job_recovered`,
        )
      }
      const job = printers.jobs.get(id)
      return {
        ...trappedOf(first),
        printer: printers.view(e),
        job: job?.endedAt === null && job.file === plateStem(name) ? job.id : null,
        start,
        plan: plan.plan,
        notes,
        watch,
        check: first.check,
        purge: plan.purge,
      }
    }),
)

const speed = tool(
  "speed",
  {
    description:
      "The running job's speed: silent (about half speed, much quieter, for overnight near sleepers), standard, sport, ludicrous. It lasts until the job ends.",
    input: Schema.Struct({
      printer: Schema.String,
      level: Schema.Literals(["silent", "standard", "sport", "ludicrous"]),
    }),
  },
  (input) =>
    Effect.gen(function* speeding() {
      const printers = yield* Printers
      const e = yield* commandable(printers, input.printer)
      const { link } = e
      const state = stateOf(link.raw)
      if (!isActive(state)) {
        return yield* Effect.fail(
          new Error(
            `${e.printer.name} has no running job (${state}); start the print, then set its speed`,
          ),
        )
      }
      yield* attempt(async () => {
        await sendChecked(link, printSpeed(link.nextSeq(), input.level))
      })
      return printers.view(e)
    }),
)

const light = tool(
  "light",
  {
    description: "The chamber light. On for prints after dark, so the camera and timelapse see.",
    input: Schema.Struct({ printer: Schema.String, on: Schema.Boolean }),
  },
  (input) =>
    Effect.gen(function* lighting() {
      const printers = yield* Printers
      const e = yield* commandable(printers, input.printer)
      const { link } = e
      yield* attempt(async () => {
        await sendAndConfirm(
          link,
          ledctrl(link.nextSeq(), input.on),
          (r) => viewOf(e.printer, r, true, new Map(), Date.now()).light === input.on,
          10_000,
        )
      })
      return printers.view(e)
    }),
)

const extrudeTool = tool(
  "extrude",
  {
    description:
      'Push filament through a hot nozzle (190 °C or more), or pull it back with a negative length, in mm ("+10", "−5" too), on an idle printer. On a two-extruder printer, `extruder` left or right (else the right).',
    input: Schema.Struct({
      printer: Schema.String,
      mm: Schema.Union([Schema.Finite, Schema.String]),
      extruder: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* extruding() {
      const printers = yield* Printers
      const e = yield* idle(printers, input.printer)
      const { link } = e
      const { name } = e.printer
      const mm = millimeters(input.mm)
      if (mm === undefined || mm === 0) {
        return yield* Effect.fail(new Error(`"${String(input.mm)}" isn't a length in mm`))
      }
      const json = takesJson(link.raw)
      if (!json && STOCK_ONLY.has(e.printer.model)) {
        return yield* Effect.fail(new Error(`${name} hasn't sent a full report yet`))
      }
      const side = input.extruder?.trim().toLowerCase() === "left" ? "left" : "right"
      const key = heaterOf(link.raw, json ? side : "nozzle")
      const h = printers.view(e).heaters.find((x) => x.key === key)
      if (key === undefined || h === undefined) {
        return yield* Effect.fail(new Error(`${name} has no ${side} extruder`))
      }
      if (h.temp < MIN_EXTRUDE_C) {
        return yield* Effect.fail(
          new Error(`${name}'s nozzle is ${h.temp}°C; heat it to ${MIN_EXTRUDE_C}°C first`),
        )
      }
      yield* attempt(async () => {
        await sendChecked(
          link,
          json
            ? extrusion(link.nextSeq(), key === "left" ? 1 : 0, mm)
            : extrude(link.nextSeq(), mm, 150),
        )
      })
      return printers.view(e)
    }),
)

const loadTool = tool(
  "load",
  {
    description:
      "Load an AMS slot's filament (A1, B2, HT1...) into the extruder with the printer's own routine (it heats, cuts and pulls back what's fed, then feeds and purges the new one), or slot \"unload\" to unload what's fed now. Idle printers only; it answers once the printer takes it, while the routine runs on.",
    input: Schema.Struct({ printer: Schema.String, slot: Schema.String }),
  },
  (input) =>
    Effect.gen(function* loading() {
      const printers = yield* Printers
      const e = yield* idle(printers, input.printer)
      const { link } = e
      const { name } = e.printer
      const v = printers.view(e)
      if (v.slots.length === 0) {
        return yield* Effect.fail(new Error(`${name} has no AMS`))
      }
      const fed = v.slots.find((x) => x.active)
      const from = fed === undefined ? -1 : trayTempOf(link.raw, fed.tray)
      const wanted = input.slot.trim().toLowerCase()
      if (wanted === "unload" || wanted === "none") {
        if (fed === undefined) {
          return yield* Effect.fail(new Error(`Nothing's loaded on ${name}`))
        }
        yield* attempt(async () => {
          await sendChecked(
            link,
            changeFilament(link.nextSeq(), { ams: Math.floor(fed.tray / 4), from, to: -1 }),
          )
        })
        return printers.view(e)
      }
      const s = v.slots.find((x) => x.slot.toLowerCase() === wanted)
      if (s === undefined) {
        return yield* Effect.fail(
          new Error(`${name} has no slot ${input.slot} (${v.slots.map((x) => x.slot).join(", ")})`),
        )
      }
      if (!s.loaded) {
        return yield* Effect.fail(new Error(`${s.slot} on ${name} is empty`))
      }
      if (s.active) {
        return yield* Effect.fail(new Error(`${s.slot} is already loaded on ${name}`))
      }
      yield* attempt(async () => {
        await sendChecked(
          link,
          changeFilament(link.nextSeq(), {
            ams: Math.floor(s.tray / 4),
            slot: s.tray % 4,
            from,
            to: trayTempOf(link.raw, s.tray),
          }),
        )
      })
      return printers.view(e)
    }),
)

/** The printer's own timelapse's local name: video_2026-10-20_21-30-05.avi -> 2026-10-20_2130_<id>_native.avi. */
const nativeName = (printer: string, remote: string) => {
  const m = /(?<day>\d{4}-\d{2}-\d{2})_(?<h>\d{2})-(?<min>\d{2})/u.exec(remote)?.groups
  return m?.day === undefined
    ? `${printer}_native_${remote}`
    : `${m.day}_${m.h ?? ""}${m.min ?? ""}_${printer}_native${path.extname(remote)}`
}

const fetchNative = async (printers: typeof Printers.Service, e: Entry, all: boolean) => {
  const { id } = e.printer
  const there = await printers.card.list(id, "/timelapse")
  const videos = there
    .map((f) => f.name)
    .filter((f) => /\.(?:avi|mp4)$/iu.test(f))
    .toSorted()
  if (videos.length === 0) {
    throw new Error(`${e.printer.name} has no timelapses in /timelapse on its card`)
  }
  const root = timelapseRoot()
  const wanted = (all ? videos : videos.slice(-1)).map((remote) => ({
    remote,
    dest: path.join(root, nativeName(id, remote)),
  }))
  const had = wanted.filter((w) => existsSync(w.dest)).map((w) => w.dest)
  const saved: string[] = []
  // One at a time, as the CLI fetched them.
  const fetchEach = async (left: readonly { remote: string; dest: string }[]): Promise<void> => {
    const [w, ...rest] = left
    if (w !== undefined) {
      await printers.card.download(id, `/timelapse/${w.remote}`, w.dest)
      saved.push(w.dest)
      await fetchEach(rest)
    }
  }
  await fetchEach(wanted.filter((w) => !had.includes(w.dest)))
  return { saved, had }
}

const timelapse = tool(
  "timelapse",
  {
    description:
      "Every print records a camera timelapse (mp4 plus a .jpg preview). list: what's recording, frames folders not yet a video, and the newest videos. latest: a recording's newest frame. start/stop: a printer's recording by hand (stop still encodes what it has). fetch: the printer's own timelapse from its card (all: every one). encode: a frames folder from list into its video.",
    input: Schema.Struct({
      action: Schema.Literals(["list", "latest", "fetch", "start", "stop", "encode"]),
      printer: Schema.optionalKey(Schema.String),
      all: Schema.optionalKey(Schema.Boolean),
      frames: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* filming() {
      const printers = yield* Printers
      const { recorders } = printers
      const { action, frames } = input
      if (action === "list") {
        return recorders.list()
      }
      if (action === "encode") {
        if (frames === undefined) {
          return yield* Effect.fail(new Error("encode needs frames"))
        }
        return yield* attempt(async () => await recorders.encode(frames))
      }
      if (input.printer === undefined) {
        return yield* Effect.fail(new Error(`${action} needs a printer`))
      }
      const e = yield* find(printers, input.printer)
      const { id } = e.printer
      if (action === "latest") {
        return yield* Effect.try({
          try: () => recorders.latest(id),
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        })
      }
      if (action === "start") {
        const job = e.link.raw.subtask_name
        const source = typeof job === "string" && job !== "" ? job : "print"
        return yield* attempt(async () => await recorders.start(id, source, INTERVAL_S))
      }
      if (action === "stop") {
        const rec = yield* attempt(async () => await recorders.stop(id))
        if (!rec) {
          return yield* Effect.fail(new Error(`${e.printer.name} has no recording`))
        }
        return { stopped: rec.printer, video: rec.out }
      }
      return yield* attempt(async () => await fetchNative(printers, e, input.all === true))
    }),
)

const jobsTool = tool(
  "jobs",
  {
    description:
      "Printing history, newest first: each job's printer, plate, start and end, outcome (finished, failed, cancelled, stopped, lost, running; paused true while a running one is paused), reason, layers, minutes printing (pauses left out) and timelapse (recording, encoding, saved with its video and preview, failed, none).",
    readOnly: true,
    input: Schema.Struct({
      printer: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* listing() {
      const printers = yield* Printers
      const only =
        input.printer === undefined ? undefined : (yield* find(printers, input.printer)).printer.id
      const now = Date.now()
      const all = history().filter((j) => only === undefined || j.printer === only)
      return {
        jobs: all.slice(0, input.limit ?? all.length).map((j) => {
          const e = printers.entries.find((x) => x.printer.id === j.printer)
          const live =
            j.endedAt === null && e?.link.online() === true ? printers.view(e) : undefined
          const printed = printingMs(j, j.endedAt ?? now)
          return {
            id: j.id,
            printer: j.printer,
            name: j.name,
            file: j.file,
            startedAt: j.startedAt,
            endedAt: j.endedAt,
            outcome: j.outcome,
            ...(j.endedAt === null && j.pausedAt !== undefined ? { paused: true } : {}),
            ...(j.reason === undefined ? {} : { reason: j.reason }),
            layer: live?.layer ?? j.layer,
            layers: live?.layers ?? j.layers,
            minutes: printed === null ? null : Math.round(printed / 60_000),
            timelapse: j.timelapse,
          }
        }),
      }
    }),
)

/** A printer that's online and takes commands, or why not. */
const commandable = (printers: typeof Printers.Service, name: string) =>
  Effect.gen(function* checking() {
    const e = yield* find(printers, name)
    if (!e.link.commands) {
      return yield* Effect.fail(new Error("Commands are off"))
    }
    if (!e.link.online()) {
      return yield* Effect.fail(new Error(`${e.printer.name} is offline`))
    }
    return e
  })

/** Printers that refuse hand-sent G-code: heat and the extruder reach them as Bambu's JSON commands. */
const STOCK_ONLY = new Set(["P2S", "H2C"])

/** A printer that takes hand-sent G-code: one of STOCK_ONLY refuses it. */
const takesGcode = (printers: typeof Printers.Service, name: string) =>
  Effect.gen(function* checking() {
    const e = yield* commandable(printers, name)
    if (STOCK_ONLY.has(e.printer.model)) {
      return yield* Effect.fail(
        new Error(
          `${e.printer.name} (${e.printer.model}) takes no hand-sent G-code; unload it with load (an AMS) or on its screen`,
        ),
      )
    }
    return e
  })

/** A printer that takes commands and is idle: no job on it, none on its way to it. */
const idle = (printers: typeof Printers.Service, name: string) =>
  Effect.gen(function* checking() {
    const e = yield* commandable(printers, name)
    const { id } = e.printer
    if (isActive(stateOf(e.link.raw))) {
      return yield* Effect.fail(new Error(`${e.printer.name} is printing`))
    }
    if (printers.sending.has(id) || printers.starts.has(id)) {
      return yield* Effect.fail(new Error(`${e.printer.name} has a job on its way`))
    }
    return e
  })

/** Off asked for mid-print, by printer and heaters: the same again within this long goes ahead. */
const OFF_CONFIRM_MS = 20_000
const offsAsked = new Map<string, number>()

const degreesIn = Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String]))

const heat = tool(
  "heat",
  {
    description:
      "Set heaters' targets in °C (\"Off\" or 0 turns one off): nozzle (on a two-extruder printer left and right; nozzle there means the right), bed, chamber (H2 only: 40 to 65, under 40 is off). Each one given is set; the rest stay. On an idle printer it holds the heat for `minutes` (default 45), setting it again as the printer lets it drop, until it runs out (then it cools), a job starts, or hold releases it. Mid-print it corrects a wrong temperature live (say what changed and why); a nozzle or the bed off mid-print ruins the print, so that needs `confirm: true` (or the same off asked again within 20 s, as the widget's second Set).",
    input: Schema.Struct({
      printer: Schema.String,
      nozzle: degreesIn,
      left: degreesIn,
      right: degreesIn,
      bed: degreesIn,
      chamber: degreesIn,
      minutes: Schema.optionalKey(Schema.Finite),
      confirm: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.gen(function* heating() {
      const printers = yield* Printers
      const e = yield* commandable(printers, input.printer)
      const { link } = e
      const { id, name } = e.printer
      if (!takesJson(link.raw) && STOCK_ONLY.has(e.printer.model)) {
        return yield* Effect.fail(new Error(`${name} hasn't sent a full report yet`))
      }
      const asked = askedOf(link.raw, e.printer, input)
      if (typeof asked === "string") {
        return yield* Effect.fail(new Error(asked))
      }
      const printing = isActive(stateOf(link.raw))
      const ruins = asked.filter(([k, t]) => t === 0 && k !== "chamber").map(([k]) => k)
      if (printing && ruins.length > 0 && input.confirm !== true) {
        const key = `${id}:${ruins.join(",")}`
        const at = offsAsked.get(key)
        const now = Date.now()
        if (at === undefined || now - at > OFF_CONFIRM_MS) {
          offsAsked.set(key, now)
          return yield* Effect.fail(new Error(`Off ruins ${name}'s print. Set again to confirm`))
        }
        offsAsked.delete(key)
      }
      const targets: Partial<Record<HeaterKey, number>> = Object.fromEntries(asked)
      if (printing) {
        printers.holds.delete(id)
      } else {
        const held = Object.fromEntries(
          Object.entries({ ...printers.holds.get(id)?.targets, ...targets }).filter(
            ([, t]) => t !== 0,
          ),
        )
        if (Object.keys(held).length === 0) {
          printers.holds.delete(id)
        } else {
          const minutes = Math.min(180, Math.max(1, input.minutes ?? HOLD_MS / 60_000))
          const now = Date.now()
          printers.holds.set(id, {
            targets: held,
            until: now + minutes * 60_000,
            slippedAt: undefined,
            sentAt: now,
          })
        }
      }
      yield* attempt(async () => {
        for (const [key, t] of asked) {
          // One at a time, each confirmed by the printer's report.
          // oxlint-disable-next-line no-await-in-loop
          await sendAndConfirm(
            link,
            heatRequest(link.raw, key, t, link.nextSeq()),
            (r) => targetOf(r, key) === t,
            10_000,
          )
        }
      })
      return printers.view(e)
    }),
)

const hold = tool(
  "hold",
  {
    description:
      "A printer's heat hold (heat starts one). extend: `minutes` more (default 45). release: stop holding; the heaters stay where they are and the printer lets them fall on its own. heat with its heaters Off cools it now.",
    input: Schema.Struct({
      printer: Schema.String,
      action: Schema.Literals(["extend", "release"]),
      minutes: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* holding() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const h = printers.holds.get(e.printer.id)
      if (!h) {
        return yield* Effect.fail(new Error(`${e.printer.name} isn't holding any heat`))
      }
      if (input.action === "release") {
        printers.holds.delete(e.printer.id)
      } else {
        const minutes = Math.min(180, Math.max(1, input.minutes ?? HOLD_MS / 60_000))
        h.until = Math.max(h.until, Date.now()) + minutes * 60_000
      }
      return printers.view(e)
    }),
)

const unloadTool = tool(
  "unload",
  {
    description:
      "Unload the external spool's filament on an idle printer: wait for the nozzle to be hot, push a little to soften the tip, then pull it up past the gears so it can be drawn out at the back. Heat it first (190° or more; the filament's own temperature).",
    input: which,
  },
  (input) =>
    Effect.gen(function* unloading() {
      const printers = yield* Printers
      const e = yield* takesGcode(printers, input.printer)
      const { link } = e
      const v = printers.view(e)
      if (isActive(v.state)) {
        return yield* Effect.fail(new Error(`${e.printer.name} is printing`))
      }
      const fed = v.slots.find((s) => s.active)
      if (fed) {
        return yield* Effect.fail(new Error(`${e.printer.name} is fed from the AMS (${fed.slot})`))
      }
      const temp = printers.holds.get(e.printer.id)?.targets.nozzle ?? v.nozzleTarget
      if (temp < MIN_EXTRUDE_C) {
        return yield* Effect.fail(
          new Error(`Heat ${e.printer.name} first: unloading needs ${MIN_EXTRUDE_C}°`),
        )
      }
      yield* attempt(async () => {
        await sendAndConfirm(
          link,
          unload(link.nextSeq(), temp),
          (r) => r.hw_switch_state === 0,
          Math.max(40_000, (temp - v.nozzle) * 1000),
        )
      })
      return printers.view(e)
    }),
)

const rename = tool(
  "rename",
  {
    description: "Rename a printer. Names are unique, whatever the case.",
    input: Schema.Struct({ printer: Schema.String, name: Schema.String }),
  },
  (input) =>
    Effect.gen(function* renaming() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const name = input.name.trim()
      if (name === "" || /[\r\n]/u.test(name)) {
        return yield* Effect.fail(new Error("A printer needs a name on one line"))
      }
      const lower = name.toLowerCase()
      const taken = printers.entries.find(
        (x) => x !== e && (x.printer.name.toLowerCase() === lower || x.printer.id === lower),
      )
      if (taken) {
        return yield* Effect.fail(new Error(`Another printer is called ${name}`))
      }
      const from = e.printer.name
      if (!SIM) {
        yield* Effect.try({
          try: () => {
            writeName(e.printer.id, name)
          },
          catch: (error) => (error instanceof Error ? error : new Error(String(error))),
        })
      }
      e.printer = { ...e.printer, name }
      printers.emit(PrinterRenamed.make({ printer: e.printer.id, name, from }))
      return printers.view(e)
    }),
)

// ── Adding and removing printers ──

const PENDING = path.resolve("pending-printers.json")
const USE = "Printer access code"

const Pending = Schema.Record(
  Schema.String,
  Schema.Struct({
    secretKey: Schema.String,
    name: Schema.String,
    model: Schema.String,
    host: Schema.String,
    serial: Schema.String,
  }),
)
const decodePending = Schema.decodeUnknownOption(Schema.fromJsonString(Pending))

const pending = (): typeof Pending.Type => {
  if (!existsSync(PENDING)) {
    return {}
  }
  const read = decodePending(readFileSync(PENDING, "utf-8"))
  return read._tag === "Some" ? read.value : {}
}

/** Each printer's error codes told and not cleared, with when each was last reported: a restart
 * doesn't tell a standing one again. */
const ERRORS_FILE = "errors.json"
/** How stale a code's time in ERRORS_FILE may get before it's written again. */
const ERRORS_KEEP_MS = 5 * 60_000
const decodeErrors = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Finite))),
)
const loadErrors = (): Map<string, Map<string, number>> => {
  if (!existsSync(ERRORS_FILE)) {
    return new Map()
  }
  const read = decodeErrors(readFileSync(ERRORS_FILE, "utf-8"))
  return new Map(
    read._tag === "Some"
      ? Object.entries(read.value).map(([id, codes]) => [id, new Map(Object.entries(codes))])
      : [],
  )
}
const saveErrors = (all: ReadonlyMap<string, ReadonlyMap<string, number>>) => {
  try {
    writeFileAtomic(
      ERRORS_FILE,
      JSON.stringify(Object.fromEntries([...all].map(([id, m]) => [id, Object.fromEntries(m)]))),
    )
  } catch {
    // Not kept, a restart only tells a standing code once more.
  }
}

const keepPending = (all: typeof Pending.Type) => {
  writeFileAtomic(PENDING, `${JSON.stringify(all, null, 2)}\n`, 0o600)
}

/** A printer's id: its name as lowercase words joined by dashes. */
const idOf = (name: string) =>
  name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "")

const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u
const SERIAL = /^[A-Za-z0-9]{8,24}$/u

const fail = (words: string) => Effect.fail(new Error(words))

/** Why a name can't be used for another printer, or null. */
const nameTaken = (printers: typeof Printers.Service, name: string) => {
  const id = idOf(name)
  const lower = name.toLowerCase()
  if (id === "") {
    return "A printer needs a name"
  }
  if (
    hasEnvFile(id) ||
    printers.entries.some((x) => x.printer.id === id || x.printer.name.toLowerCase() === lower)
  ) {
    return `Another printer is called ${name}`
  }
  return null
}

const addTool = tool(
  "add_printer",
  {
    description:
      "Sets up a Bambu printer on the LAN: its name, IP address (or host) and serial (from `discover`, or its screen), and optionally its model (P1P, P1S, X1C, A1, A1 mini, H2C, P2S...; else read from the serial). The access code (from the printer's screen) is never an argument: this opens a card where the user types it, sealed so it never passes through chat or a model. The printer connects once they do; its widget is listed from the extension's next start.",
    input: Schema.Struct({
      name: Schema.String,
      host: Schema.String,
      serial: Schema.String,
      model: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* adding() {
      const printers = yield* Printers
      const asks = yield* Asks
      const name = input.name.trim()
      const host = input.host.trim()
      const serial = input.serial.trim().toUpperCase()
      if (/[\r\n]/u.test(name)) {
        return yield* fail("A printer needs a name on one line")
      }
      const taken = nameTaken(printers, name)
      if (taken !== null) {
        return yield* fail(taken)
      }
      if (!HOST.test(host)) {
        return yield* fail(`${host} isn't an address`)
      }
      if (!SERIAL.test(serial)) {
        return yield* fail(`${serial} isn't a serial`)
      }
      if (printers.entries.some((x) => readConnection(x.printer.id).serial === serial)) {
        return yield* fail(`A printer with serial ${serial} is already set up`)
      }
      const model = input.model?.trim() ?? modelOf(serial)
      const pair = yield* Effect.promise(async () => await sealedKey())
      const opened = yield* asks.open({
        title: `Access code for ${name}`,
        kind: "sealed",
        body: `${name} at ${host}: its access code, from the printer's screen.`,
        answerTo: "printer_code",
        sealed: { key: pair.key, use: USE },
      })
      keepPending({
        ...pending(),
        [opened.id]: { secretKey: pair.secretKey, name, model, host, serial },
      })
      return { item: opened.id, name, host, serial, model, waitingFor: "access code" }
    }),
)

const codeTool = tool(
  "printer_code",
  {
    description: "The core hands back the sealed access code of an Access code card.",
    appOnly: true,
    input: Schema.Struct({
      item: Schema.String,
      status: Schema.optionalKey(Schema.String),
      use: Schema.optionalKey(Schema.String),
      enc: Schema.optionalKey(Schema.String),
      ct: Schema.optionalKey(Schema.String),
    }),
  },
  (input) =>
    Effect.gen(function* opening() {
      const printers = yield* Printers
      const all = pending()
      const p = all[input.item]
      if (p === undefined || input.enc === undefined || input.ct === undefined) {
        return { ok: false }
      }
      const { enc, ct } = input
      const secret = yield* Effect.tryPromise({
        try: async () => await openSealed(p.secretKey, input.item, input.use ?? USE, { enc, ct }),
        catch: () => new Error("Can't open it"),
      })
      const accessCode = secret.trim()
      if (accessCode === "" || /\s/u.test(accessCode)) {
        return yield* fail("An access code is one word, as the printer shows it")
      }
      const taken = nameTaken(printers, p.name)
      if (taken !== null) {
        return yield* fail(taken)
      }
      const { [input.item]: _, ...rest } = all
      const id = idOf(p.name)
      yield* Effect.try({
        try: () => {
          addPrinter({
            id,
            name: p.name,
            model: p.model,
            host: p.host,
            serial: p.serial,
            accessCode,
          })
          keepPending(rest)
        },
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      printers.add({ id, name: p.name, model: p.model, jobOutcomes: true })
      return { ok: true, printer: id }
    }),
)

const removeTool = tool(
  "remove_printer",
  {
    description:
      "Forgets a printer added with add_printer: its session and camera stop and its widget goes. Its job history stays. A printer set up by an <id>.env file is removed by deleting that file; not here. Not while it's printing.",
    input: which,
  },
  (input) =>
    Effect.gen(function* removing() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const { id, name } = e.printer
      if (hasEnvFile(id)) {
        return yield* fail(`${name} is set up by ${id}.env; delete that file to remove it`)
      }
      if (isActive(printers.view(e).state)) {
        return yield* fail(`${name} is printing; stop it first`)
      }
      const gone = yield* Effect.try({
        try: () => removePrinter(id),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      if (!gone) {
        return yield* fail(`${name} wasn't added with add_printer`)
      }
      printers.drop(id)
      return { removed: name }
    }),
)

/** The longest wait answers in; past it, a watch on the printers' events (job_finished...). */
const WAIT_MAX_MIN = 5

const wait = tool(
  "wait",
  {
    description: `Follow a printer a short while until something happens: started (a job is on it), printing (the first layer is going down), done (the job ended), layer or percent (reached \`value\`), change (its state moved). It answers at once, reached false with \`stopped\` (paused, failed, cancelled, ended, offline, error) and the printer's state and error codes, when the printer goes anywhere that isn't on the way: act on that, don't wait again. A start print is recovering on its own isn't one (\`start\` says). At most \`minutes\` (default and most ${WAIT_MAX_MIN}); never to follow a print you sent: set the \`watch\` print answers with (autonomy_expect on printers.milestone) and end the turn.`,
    readOnly: true,
    input: Schema.Struct({
      printer: Schema.String,
      until: Schema.Literals(GOALS),
      value: Schema.optionalKey(Schema.Finite),
      minutes: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* waiting() {
      const printers = yield* Printers
      const e = yield* find(printers, input.printer)
      const { link } = e
      const judge = new Judge(input.until, input.value ?? 0, link.raw)
      let verdict: Verdict | null = null
      const test = () => {
        // A pause the start's watch is recovering is on the way; its own stop and new start too.
        if (printers.starts.get(e.printer.id)?.recovering === true) {
          return false
        }
        verdict = judge.look(link.raw, link.online())
        return verdict !== null
      }
      const minutes = Math.min(WAIT_MAX_MIN, Math.max(0.1, input.minutes ?? WAIT_MAX_MIN))
      const began = Date.now()
      yield* attempt(async () => await link.waitFor(test, minutes * 60_000))
      const v = printers.view(e)
      const found = verdict as Verdict | null
      const watch = printers.starts.get(e.printer.id)
      const homing = v.errors.some((x) => x.code === HOMING) && v.state === "PAUSE"
      return {
        reached: found?.reached === true,
        stopped: found !== null && !found.reached ? found.why : null,
        timedOut: found === null,
        waited_s: Math.round((Date.now() - began) / 1000),
        state: v.state,
        phase: v.phase,
        ...(v.stage === undefined ? {} : { stage: v.stage }),
        layer: v.layer,
        errors: v.errors,
        ...(watch ? { start: { recovering: watch.recovering, recoveries: watch.recoveries } } : {}),
        ...(homing
          ? {
              note:
                watch?.recoveries.some((r) => r.code === HOMING) === true
                  ? "0500809C again after its one automatic restart: it needs a look (Home on the printer, the plate's corners)"
                  : "0500809C (homing) before anything printed: stop it and print the plate again",
            }
          : {}),
        printer: v,
      }
    }),
)

// ── Widgets ──

/**
 * One printer as its widget draws it: its line (its mark when it needs someone, its name, where it's
 * at), its live camera in its own shape, and a Pick per AMS slot and the external spool. Only the
 * user's clients call it.
 */
const cardTool = (p: Printer) =>
  tool(
    `card_${p.id}`,
    { description: `${p.name} as its widget draws it.`, readOnly: true, appOnly: true },
    () =>
      Effect.gen(function* drawing() {
        const printers = yield* Printers
        const e = yield* find(printers, p.id)
        const v = printers.view(e)
        const busy = isActive(v.state) || printers.sending.has(p.id) || printers.starts.has(p.id)
        return {
          line: lineOf(v, printers.doneAt(v)),
          heat: { cells: controlsFor(v, busy) },
          camera: { printer: p.id, fresh: true },
          // A printer that's off has no picture, and no room is kept for one.
          on: v.online,
          shape: e.camera.shape,
        }
      }),
  )

const cards = PRINTERS.map(cardTool)

// A printer is one cell: its name and where it's at, its live camera, and what it holds and its heat under
// that. Nothing lies on the picture, and it's whole, in the camera's own shape.
const printerWidget = (p: Printer): WidgetDef => ({
  name: `printer-${p.id}`,
  title: p.name,
  surfaces: ["space"],
  resource: `ui://printers/printer-${p.id}`,
  size: {
    aspect: "wide",
    ratio: 16 / 9,
    min: { cols: 3, rows: 2 },
    preferred: { cols: 4, rows: 3 },
    max: { cols: 6, rows: 4 },
  },
  tool: `card_${p.id}`,
  refresh: [
    StateChanged.type,
    PrinterRenamed.type,
    JobStarted.type,
    JobProgress.type,
    JobFinished.type,
    JobFailed.type,
    FilamentRanOut.type,
    PrinterError.type,
    SlotsChanged.type,
    Vitals.type,
  ],
  jot: () => `
status @line.label mark:@line.mark detail:@line.detail note:@line.note alert:@line.alert
feed tool:camera args:@camera every:1000 ratio:@shape when:@on
wrap @line.cells
  pick ^label swatch:^swatch title:^title current:^current args:^args strong:^strong !set_filament
    ${swapJot(readStock()).join("\n    ")}
wrap @heat.cells
  pick ^label title:^title current:^current args:^args groups:^groups action:^action press:^press strong:^strong
`,
})

export const printersApp = defineApp<Printers | AsksService>({
  name: APP,
  version: "1",
  instructions: [
    "Bambu printers on the LAN, as status lists them (model, external spool, AMS slots A1-A4, HT1 for an AMS HT). Name the printer whenever you report on one.",
    "Designing a part to print: read rules (design) first.",
    "Printing: inspect STLs made elsewhere and pick the bed face; slice; read the summary (time, filament_g, objects, bed_C) and every check WARNING, and say the time; confirm the printer's bed is clear (FINISH means the last part is likely still on it); FAILED or FINISH and their old errors are the last job's and never hold a send (status: sendable), so send it rather than waiting for idle or asking for the error to be cleared; print (dryRun first to see the plan): it follows the start to the first layer and recovers its known pauses itself, so read its start; then set its answer's watch with autonomy_expect and end the turn, in whatever space the print is for. Every print records a timelapse (timelapse list; timelapse_saved says where); jobs is the history.",
    "Watching a print: never poll status or camera or block in wait. printers.milestone events say it by themselves, each once per job, `what` being started, first_layer, paused, error, stalled (no progress for 15 min), offline (no word for 5 min), camera (no picture for 10 min), finished or failed, with printer (its id), file, job and reason. One autonomy_expect on them (the `watch` print answers with; for a print started elsewhere, the same `when` on payload.printer and payload.file or payload.job, `check` on finished or failed) lasts the print. A wake shows its camera frames: judge the first layer from those, in that turn, and end on nothing when it's good; look at the camera again only when they hide it.",
    "One part failing mid-print (spaghetti, knocked loose) while the others print fine: skip it rather than stop the job. skip without objects lists the plate's objects with where each sits on the bed (seen from the printer's front); match the failed one on the camera to that, and when you can't tell which it is, ask with the picture instead of guessing.",
    "Swapping the external spool: heat to the old filament's temperature, unload, have the new one fed in, extrude until it runs clean, then set_filament.",
    "heat sets any heater (nozzle, left/right on an H2, bed, chamber on an H2), mid-print too; extrude and load (an AMS slot, or unload) only on an idle printer. The widgets' controls call the same tools.",
    "After a spool swap, set_filament on that slot or the external spool right away: print matches the plate against what the printer reports.",
    "add_printer opens a card where the user types the printer's access code (sealed: never ask for it in chat); remove_printer forgets one added that way. A new printer's widget is listed from the extension's next start.",
    "stock: the filaments on hand (type and RRGGBB), which the widgets' slot swap offers first; set it whenever what's on hand changes.",
  ].join("\n"),
  tools: [
    status,
    board,
    camera,
    files,
    setFilament,
    stock,
    pause,
    resume,
    stop,
    skip,
    watchTool,
    watchAnswer,
    options,
    print,
    wait,
    heat,
    hold,
    unloadTool,
    rename,
    addTool,
    codeTool,
    removeTool,
    speed,
    light,
    extrudeTool,
    loadTool,
    timelapse,
    jobsTool,
    ...makingTools,
    ...cards,
  ],
  events: EVENTS,
  widgets: PRINTERS.map(printerWidget),
})
