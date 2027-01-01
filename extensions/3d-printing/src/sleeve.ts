// A false alarm on the P2S: a pause on 05008093 ("The nozzle silicone sleeve is not installed") with the
// sleeve on. Resumed on its own, with no card; only a printer that won't resume tells the usual way.
import type { Draft } from "switch-ext-kit"

import { JobPaused, PrinterError } from "./events.ts"
import type { View } from "./state.ts"

export const SLEEVE = "05008093"
/** Retries after the first resume, when the printer answers ERROR STATE (it isn't ready to resume yet). */
export const RETRIES = 3
export const RETRY_MS = 5000

/** Whether the printer is paused on the sleeve code. */
export const pausedOnSleeve = (v: View) =>
  v.state === "PAUSE" && v.errors.some((x) => x.code === SLEEVE)

const held = (d: Draft) =>
  d.type === JobPaused.type ||
  (d.type === PrinterError.type &&
    typeof d.payload === "object" &&
    d.payload !== null &&
    "code" in d.payload &&
    d.payload.code === SLEEVE)

/** The drafts for a pause on the sleeve code (its pause and its error), held back from the rest. */
export const holdSleeve = (v: View, drafts: readonly Draft[]) => {
  if (!pausedOnSleeve(v)) {
    return { pass: drafts, held: [] as Draft[] }
  }
  return { pass: drafts.filter((d) => !held(d)), held: drafts.filter(held) }
}

export interface SleeveHands {
  /** The same resume the tool does: resolves once the printer runs, throws when it won't. */
  readonly resume: () => Promise<void>
  /** Whether it's still paused on the sleeve code. */
  readonly stillPaused: () => boolean
  readonly wait: (ms: number) => Promise<void>
}

/** Resumes, and again after a delay up to RETRIES times; whether the job is going. */
export const resumeSleeve = async (hands: SleeveHands): Promise<boolean> => {
  for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
    if (attempt > 0) {
      // One try at a time, as the printer answers them.
      // oxlint-disable-next-line no-await-in-loop
      await hands.wait(RETRY_MS)
    }
    if (!hands.stillPaused()) {
      return true
    }
    try {
      // oxlint-disable-next-line no-await-in-loop
      await hands.resume()
      return true
    } catch {
      // ERROR STATE or no confirmation: try again after the delay.
    }
  }
  return !hands.stillPaused()
}
