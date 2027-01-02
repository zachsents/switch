// A print's start seen through to its first layer, recovered once from the pauses a start throws
// before anything prints.
import { CANCELED, errorsOf, isActive, RefusedError } from "./state.ts"
import type { Raw } from "./state.ts"

/** Paused while homing, before anything printed: resume doesn't clear it, a fresh start does. */
export const HOMING = "0500809C"
/** Paused on "plate marker not detected", before the first layer: resumed with the check off. */
export const MARKER = "05008062"
/** "Device is busy and cannot start new task": a plate sent before the last job's cancel was through. */
export const BUSY = "05004004"

export const GOALS = ["started", "printing", "done", "layer", "percent", "change"] as const
export type Goal = (typeof GOALS)[number]

const NO_TEXTS: ReadonlyMap<string, string> = new Map()
const stateOf = (raw: Raw) => (typeof raw.gcode_state === "string" ? raw.gcode_state : "")
const num = (raw: Raw, key: string) => (typeof raw[key] === "number" ? raw[key] : 0)
/** Its error codes (HMS and print_error), but the cancel a stop leaves: FAILED says that. */
export const codesOf = (raw: Raw) =>
  errorsOf(raw, NO_TEXTS)
    .map((e) => e.code)
    .filter((c) => c !== CANCELED)

/** What a start's watch did for it: the code it met and what it did about it. */
export interface Recovery {
  readonly code: string
  readonly action: "restarted" | "resumed"
  readonly at: number
}

export type StartOutcome =
  /** The first layer is going down. */
  | "printing"
  /** Paused before the first layer, on something it doesn't recover from (or met again). */
  | "paused"
  /** The job ended before its first layer (stopped, failed). */
  | "ended"
  /** A recovery itself failed (the stop or the new start). */
  | "unrecovered"
  /** Another print took the printer. */
  | "replaced"
  /** Watched an hour with no first layer. */
  | "timeout"

export interface StartResult {
  readonly outcome: StartOutcome
  readonly recoveries: readonly Recovery[]
  readonly state: string
  readonly layer: number
  readonly errors: readonly string[]
  readonly problem?: string
}

/** What a start's watch acts with: the printer's reports, and the commands it recovers with. */
export interface Hands {
  readonly raw: () => Raw
  readonly online: () => boolean
  /** Stops the job; resolves once the printer shows it stopped. */
  readonly stop: () => Promise<void>
  /**
   * Sends the same plate again; resolves once the printer shows the job, throws RefusedError when the
   * printer turned it down. `ready` is called right before the start command: when it throws,
   * nothing is sent.
   */
  readonly again: (ready: () => void) => Promise<void>
  /** Turns the plate marker check off and resumes; resolves once it runs. */
  readonly resume: () => Promise<void>
  /** Told after each recovery. */
  readonly recovered: (r: Recovery) => void
  /** Told when a recovery failed, with why. */
  readonly unrecovered: (problem: string) => void
  /** True once `test` holds for the printer's reports, false after `ms`. */
  readonly until: (test: (raw: Raw) => boolean, ms: number) => Promise<boolean>
  readonly wait: (ms: number) => Promise<void>
  /** A line for the log. */
  readonly note: (words: string) => void
  /** The plate's name as the printer shows its job. */
  readonly file: string
  readonly now: () => number
}

const WATCH_MS = 3_600_000
/**
 * How long a stopped job's cancel may take to show. An H2C or P2S goes FAILED first and says CANCELED
 * 2 to 7 s later (23 s once); a plate sent in between is refused as BUSY.
 */
export const CANCEL_MS = 60_000
/** Left after the cancel shows, before the plate goes again. */
export const SETTLE_MS = 5000
/** The waits before each retry of a plate refused as BUSY. */
export const RETRY_MS = [10_000, 20_000, 30_000, 60_000] as const
/** How long a refusal's BUSY may take to show in the reports, after the printer's reply. */
const SAID_MS = 5000
/** The states a printer with no job on it reports. */
const FREE: ReadonlySet<string> = new Set(["IDLE", "FINISH", "FAILED"])

const canceled = (raw: Raw) => errorsOf(raw, NO_TEXTS).some((e) => e.code === CANCELED)
const saysBusy = (raw: Raw) => codesOf(raw).includes(BUSY)

/**
 * A print's start, from the job showing to its first layer. A pause before anything prints on
 * 0500809C (homing) is stopped and the plate sent again, once, when the printer is through cancelling
 * (a send refused as BUSY is retried, RETRY_MS); on 05008062 (plate marker) the check is turned off and
 * the job resumed, once. Anything else ends the watch with where it stands.
 */
export class Start {
  readonly settled: Promise<StartResult>
  readonly recoveries: Recovery[] = []
  private readonly resolve!: (r: StartResult) => void
  private result: StartResult | null = null
  private busy = false
  private seenActive: boolean
  private readonly since: number
  private restarted = false
  private resumed = false
  private inFlight = false
  private sentAgain = false
  /** The layer count the last job left, still reported as this one starts: not this one's. */
  private stale: number | null
  private readonly hands: Hands

  constructor(hands: Hands) {
    this.hands = hands
    const { promise, resolve } = Promise.withResolvers<StartResult>()
    this.settled = promise
    this.resolve = resolve
    this.since = hands.now()
    this.seenActive = isActive(stateOf(hands.raw()))
    const layer = num(hands.raw(), "layer_num")
    this.stale = layer >= 1 ? layer : null
  }

  /** The layer this job is on: 0 while the count is still the last job's. */
  private layer(raw: Raw) {
    const layer = num(raw, "layer_num")
    return layer === this.stale ? 0 : layer
  }

  get done() {
    return this.result !== null
  }

  /**
   * Whether the job it watches holds the printer: seen on it and short of its first layer, or a
   * recovery under way. A job that never showed holds nothing: a send may go again.
   */
  get holding() {
    return !this.done && (this.busy || this.seenActive)
  }

  /** Whether it's on the printer's pause now, or will be on the next look: a wait leaves it be. */
  get recovering() {
    return !this.done && (this.busy || this.next(this.hands.raw()) !== null)
  }

  private next(raw: Raw): "restart" | "resume" | null {
    if (stateOf(raw) !== "PAUSE" || this.layer(raw) >= 1) {
      return null
    }
    const codes = codesOf(raw)
    if (codes.includes(HOMING) && !this.restarted) {
      return "restart"
    }
    if (codes.includes(MARKER) && !this.resumed) {
      return "resume"
    }
    return null
  }

  private settle(outcome: StartOutcome, problem?: string) {
    if (this.result) {
      return
    }
    const raw = this.hands.raw()
    this.result = {
      outcome,
      recoveries: [...this.recoveries],
      state: stateOf(raw),
      layer: this.layer(raw),
      errors: codesOf(raw),
      ...(problem === undefined ? {} : { problem }),
    }
    this.resolve(this.result)
  }

  /** Another print took the printer. */
  replace() {
    this.settle("replaced")
  }

  /** Whether a start command it sent has yet to show a job or be refused. */
  get sent() {
    return this.inFlight
  }

  /** Someone stopped the print: nothing more is sent. */
  giveUp() {
    this.settle("ended")
  }

  /** Called on every report and now and then. */
  look() {
    if (this.done || this.busy) {
      return
    }
    const raw = this.hands.raw()
    const state = stateOf(raw)
    if (!this.hands.online()) {
      if (this.hands.now() - this.since > WATCH_MS) {
        this.settle("timeout")
      }
      return
    }
    if (num(raw, "layer_num") !== this.stale) {
      this.stale = null
    }
    if (isActive(state)) {
      this.seenActive = true
    }
    if (state === "RUNNING" && this.layer(raw) >= 1) {
      this.settle("printing")
      return
    }
    const step = this.next(raw)
    if (step) {
      void this.recover(step, raw)
      return
    }
    if (state === "PAUSE") {
      this.settle(this.layer(raw) >= 1 ? "printing" : "paused")
      return
    }
    if (this.seenActive && !isActive(state) && state !== "") {
      this.settle("ended")
      return
    }
    if (this.hands.now() - this.since > WATCH_MS) {
      this.settle("timeout")
    }
  }

  /** Throws unless the plate may go: still this watch's print, on a printer that shows no job. */
  private ready() {
    if (this.done) {
      throw new Error("the print was stopped or replaced, so it isn't sent again")
    }
    if (!this.hands.online()) {
      throw new Error("the printer is offline, so it isn't sent again")
    }
    const raw = this.hands.raw()
    const state = stateOf(raw)
    if (!FREE.has(state)) {
      const file = typeof raw.subtask_name === "string" ? ` ${raw.subtask_name}` : ""
      throw new Error(`a job is on the printer (${state}${file}), so it isn't sent again`)
    }
  }

  /** Waits for the printer to report `test`, or any job showing, or this watch's end: at most CANCEL_MS. */
  private async clear(test: (raw: Raw) => boolean) {
    return await this.hands.until(
      (raw) => this.done || (this.hands.online() && (isActive(stateOf(raw)) || test(raw))),
      CANCEL_MS,
    )
  }

  /** Whether the plate sent again is on the printer; before a start went out, its job is the paused one. */
  private showing() {
    const raw = this.hands.raw()
    return (
      this.sentAgain &&
      this.hands.online() &&
      isActive(stateOf(raw)) &&
      raw.subtask_name === this.hands.file
    )
  }

  /** Whether a send failed only because the printer was busy: refused, so no job came of it. */
  private async busyRefusal(error: unknown) {
    return (
      error instanceof RefusedError &&
      (/\bbusy\b|05004004/iu.test(error.message) || (await this.hands.until(saysBusy, SAID_MS)))
    )
  }

  /** One send, checked before the upload and again right before the start command. */
  private async send() {
    this.ready()
    try {
      await this.hands.again(() => {
        this.ready()
        this.inFlight = true
        this.sentAgain = true
      })
    } finally {
      this.inFlight = false
    }
  }

  /**
   * The stopped job's plate sent again, once the printer is through cancelling. Only a refusal as BUSY
   * is retried: after anything else (no answer, a job that never showed) a job may yet come of it.
   */
  private async resend() {
    if (!(await this.clear(canceled))) {
      this.hands.note(`no ${CANCELED} ${CANCEL_MS / 1000} s after the stop`)
    }
    await this.hands.wait(SETTLE_MS)
    for (const pause of [...RETRY_MS, null]) {
      try {
        // One send at a time: each only once the one before is known refused.
        // oxlint-disable-next-line no-await-in-loop
        await this.send()
        return
      } catch (error) {
        // oxlint-disable-next-line no-await-in-loop
        const busy = await this.busyRefusal(error)
        if (this.showing()) {
          return
        }
        if (!busy) {
          throw error
        }
        if (pause === null) {
          const words = error instanceof Error ? error.message : String(error)
          throw new Error(`still busy (${BUSY}) after ${RETRY_MS.length + 1} sends: ${words}`, {
            cause: error,
          })
        }
        this.hands.note(`busy (${BUSY}); sending the plate again in ${pause / 1000} s`)
        // oxlint-disable-next-line no-await-in-loop
        await this.hands.wait(pause)
        // oxlint-disable-next-line no-await-in-loop
        await this.clear((raw) => !saysBusy(raw))
        if (this.showing()) {
          return
        }
      }
    }
  }

  private async recover(step: "restart" | "resume", raw: Raw) {
    this.busy = true
    const code = step === "restart" ? HOMING : MARKER
    try {
      if (step === "restart") {
        this.restarted = true
        await this.hands.stop()
        this.seenActive = false
        await this.resend()
      } else {
        this.resumed = true
        await this.hands.resume()
      }
      if (this.done) {
        this.busy = false
        return
      }
      const r: Recovery = {
        code,
        action: step === "restart" ? "restarted" : "resumed",
        at: this.hands.now(),
      }
      this.recoveries.push(r)
      this.hands.recovered(r)
    } catch (error) {
      const words = error instanceof Error ? error.message : String(error)
      this.busy = false
      if (!this.done) {
        const problem = `${step === "restart" ? "restarting" : "resuming"} after ${code} (state was ${stateOf(raw)}): ${words}`
        this.settle("unrecovered", problem)
        this.hands.unrecovered(problem)
      }
      return
    }
    this.busy = false
    this.look()
  }
}
