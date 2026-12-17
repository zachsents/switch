// Wait's verdicts: a printer followed until a goal, stopped short the moment it goes anywhere that
// isn't on the way (paused, failed, cancelled, the job over, offline, a new error).
import { codesOf } from "./start.ts"
import type { Goal } from "./start.ts"
import { CANCELED, errorsOf, isActive } from "./state.ts"
import type { Raw } from "./state.ts"

const NO_TEXTS: ReadonlyMap<string, string> = new Map()
const stateOf = (raw: Raw) => (typeof raw.gcode_state === "string" ? raw.gcode_state : "")
const num = (raw: Raw, key: string) => (typeof raw[key] === "number" ? raw[key] : 0)

/** Why a wait stopped short: the printer went somewhere that isn't on the way to the goal. */
export type Why = "paused" | "failed" | "cancelled" | "ended" | "offline" | "error"

export type Verdict = { readonly reached: true } | { readonly reached: false; readonly why: Why }

/**
 * One wait's judge, fed each report: reached, stopped short (paused, failed, cancelled, the job
 * ended, offline, a new error), or null to keep waiting. Errors already showing when it began
 * don't count; a pause always does, even one there from the start.
 */
export class Judge {
  private readonly first: string
  private readonly before: ReadonlySet<string>
  private seenActive: boolean
  private readonly goal: Goal
  private readonly value: number

  constructor(goal: Goal, value: number, raw: Raw) {
    this.goal = goal
    this.value = value
    this.first = stateOf(raw)
    this.before = new Set(codesOf(raw))
    this.seenActive = isActive(this.first)
  }

  /** Where a report leaves the wait: reached, stopped short, or null to keep waiting. */
  look(raw: Raw, online: boolean): Verdict | null {
    const state = stateOf(raw)
    const active = isActive(state)
    if (active) {
      this.seenActive = true
    }
    // The goals a stop or an end is part of.
    if (this.goal === "change" && state !== this.first) {
      return { reached: true }
    }
    if (this.goal === "done" && online && state !== "" && !active) {
      return { reached: true }
    }
    const why = this.offPath(raw, online)
    if (why) {
      return { reached: false, why }
    }
    if (this.reached(raw)) {
      return { reached: true }
    }
    // A job it saw that's over now (finished, idle) won't reach the goal.
    const over = this.goal !== "started" && this.seenActive && !active && state !== ""
    return over ? { reached: false, why: "ended" } : null
  }

  /** Off the way to any goal: offline, paused, failed or cancelled, a new error. */
  private offPath(raw: Raw, online: boolean): Why | null {
    const state = stateOf(raw)
    if (!online) {
      return "offline"
    }
    if (state === "PAUSE") {
      return "paused"
    }
    // A FAILED there from the start, before any job showed, is the last job's: a start may follow it.
    if (state === "FAILED" && (this.seenActive || this.first !== "FAILED")) {
      return errorsOf(raw, NO_TEXTS).some((e) => e.code === CANCELED) ? "cancelled" : "failed"
    }
    return codesOf(raw).some((c) => !this.before.has(c)) ? "error" : null
  }

  private reached(raw: Raw): boolean {
    const state = stateOf(raw)
    const active = isActive(state)
    // change and done are reached in look, before any stop counts.
    const tests: Record<Goal, () => boolean> = {
      started: () => active,
      printing: () => state === "RUNNING" && num(raw, "layer_num") >= 1,
      layer: () => active && num(raw, "layer_num") >= this.value,
      percent: () => active && num(raw, "mc_percent") >= this.value,
      change: () => false,
      done: () => false,
    }
    return tests[this.goal]()
  }
}
