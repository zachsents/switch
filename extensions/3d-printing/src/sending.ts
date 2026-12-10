// A start on its way to a printer: its upload's progress, so print answers while it goes on and a
// second print for the same printer is refused with where the first one is instead of stacking.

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
