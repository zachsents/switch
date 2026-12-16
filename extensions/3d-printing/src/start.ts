// A print's start seen through to its first layer, recovered once from the pauses a start throws
// before anything prints.
import { CANCELED, errorsOf, isActive } from "./state.ts"
import type { Raw } from "./state.ts"

/** Paused while homing, before anything printed: resume doesn't clear it, a fresh start does. */
export const HOMING = "0500809C"
/** Paused on "plate marker not detected", before the first layer: resumed with the check off. */
export const MARKER = "05008062"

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
  /** Sends the same plate again; resolves once the printer shows the job. */
  readonly again: () => Promise<void>
  /** Turns the plate marker check off and resumes; resolves once it runs. */
  readonly resume: () => Promise<void>
  /** Told after each recovery. */
  readonly recovered: (r: Recovery) => void
  readonly now: () => number
}

const WATCH_MS = 3_600_000

/**
 * A print's start, from the job showing to its first layer. A pause before anything prints on
 * 0500809C (homing) is stopped and the plate sent again, once; on 05008062 (plate marker) the check
 * is turned off and the job resumed, once. Anything else ends the watch with where it stands.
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
  private readonly hands: Hands

  constructor(hands: Hands) {
    this.hands = hands
    const { promise, resolve } = Promise.withResolvers<StartResult>()
    this.settled = promise
    this.resolve = resolve
    this.since = hands.now()
    this.seenActive = isActive(stateOf(hands.raw()))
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
    if (stateOf(raw) !== "PAUSE" || num(raw, "layer_num") >= 1) {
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
      layer: num(raw, "layer_num"),
      errors: codesOf(raw),
      ...(problem === undefined ? {} : { problem }),
    }
    this.resolve(this.result)
  }

  /** Another print took the printer. */
  replace() {
    this.settle("replaced")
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
    if (isActive(state)) {
      this.seenActive = true
    }
    if (state === "RUNNING" && num(raw, "layer_num") >= 1) {
      this.settle("printing")
      return
    }
    const step = this.next(raw)
    if (step) {
      void this.recover(step, raw)
      return
    }
    if (state === "PAUSE") {
      this.settle(num(raw, "layer_num") >= 1 ? "printing" : "paused")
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

  private async recover(step: "restart" | "resume", raw: Raw) {
    this.busy = true
    const code = step === "restart" ? HOMING : MARKER
    try {
      if (step === "restart") {
        this.restarted = true
        await this.hands.stop()
        this.seenActive = false
        await this.hands.again()
      } else {
        this.resumed = true
        await this.hands.resume()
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
      this.settle(
        "unrecovered",
        `${step === "restart" ? "restarting" : "resuming"} after ${code} (state was ${stateOf(raw)}): ${words}`,
      )
      return
    }
    this.busy = false
    this.look()
  }
}
