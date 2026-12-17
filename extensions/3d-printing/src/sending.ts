// A start on its way to a printer: its upload's progress, so print answers while it goes on and a
// second print for the same printer is refused with where the first one is instead of stacking.

import { codesOf } from "./start.ts"
import { isActive } from "./state.ts"
import type { Raw } from "./state.ts"

export type Stage = "uploading" | "starting"

export interface Sending {
  readonly file: string
  /** The plate's bytes in all. */
  readonly total: number
  readonly since: number
  stage: Stage
  /** Bytes sent so far. */
  bytes: number
}

const MB = 1_000_000

const span = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 90 ? `${s} s` : `${Math.round(s / 60)} min`
}

/** Where a start is, in a few words: "uploading X: 40.1 of 71.3 MB, 160 KB/s, about 3 min left". */
export const progressOf = (s: Sending, now: number) => {
  if (s.stage === "starting") {
    return `${s.file} is uploaded; waiting for the printer to show the job (${span(now - s.since)} in)`
  }
  const elapsed = Math.max(1, now - s.since)
  const rate = s.bytes / (elapsed / 1000)
  const left = rate > 0 ? `, about ${span(((s.total - s.bytes) / rate) * 1000)} left` : ""
  return `uploading ${s.file}: ${(s.bytes / MB).toFixed(1)} of ${(s.total / MB).toFixed(1)} MB in ${span(elapsed)}, ${Math.round(rate / 1000)} KB/s${left}`
}

/** `work`'s result if it settles within `ms`, else null (it goes on). A failure within `ms` throws. */
export const within = async <A>(work: Promise<A>, ms: number): Promise<A | null> => {
  const late = Promise.withResolvers<null>()
  const timer = setTimeout(() => {
    late.resolve(null)
  }, ms)
  try {
    return await Promise.race([work, late.promise])
  } finally {
    clearTimeout(timer)
  }
}

/** The facts of a printer a send is judged on (the status tool's view). */
export interface Target {
  readonly name: string
  readonly state: string
  readonly file?: string
  readonly layer: number
  readonly layers: number
  readonly percent: number
}

/**
 * Why a print isn't sent to this printer now, or null: only a job of its own (PREPARE, RUNNING,
 * PAUSE), a start on its way (uploading, or sent and not on the printer yet), or a start's watch
 * still short of its first layer. FAILED, FINISH and their old errors never hold a send: they're
 * the last job's, and Bambu takes a new one from either.
 */
export const busyWhy = (
  t: Target,
  sending: Sending | undefined,
  startPending: boolean,
  now: number,
): string | null => {
  if (sending) {
    return `${t.name} already has a start on its way, ${progressOf(sending, now)}; it starts on its own once it's up. Not sending another.`
  }
  if (isActive(t.state)) {
    return `${t.name} is already ${t.state === "PAUSE" ? "paused on" : "printing"} ${t.file ?? "a job"} (layer ${String(t.layer)} of ${String(t.layers)}, ${String(t.percent)}%). Not sending another.`
  }
  if (startPending) {
    return `${t.name} has a print just sent that hasn't reached its first layer (${t.state}); its start is still watched. Not sending another.`
  }
  return null
}

/**
 * The new error codes a printer shows after a send, before the job is on it, when they're a fault:
 * FAILED with a code it didn't have before the send, or a new print_error. Null while there's none
 * (codes it had before are the last job's; a new HMS notice alone isn't a refusal).
 */
export const faultAfterSend = (before: ReadonlySet<string>, raw: Raw): string[] | null => {
  const state = typeof raw.gcode_state === "string" ? raw.gcode_state : ""
  if (isActive(state)) {
    return null
  }
  const fresh = codesOf(raw).filter((c) => !before.has(c))
  if (fresh.length === 0) {
    return null
  }
  return state === "FAILED" || fresh.some((c) => c.length === 8) ? fresh : null
}
