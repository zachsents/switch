// An expectation's due time (`by` on autonomy_expect) as epoch milliseconds. Dec 2026: an epoch-ms
// `by` was read as minutes from now and scaled by 60 000 again, a time 3 million years out that
// Temporal refused ("outside of supported range for Temporal.Instant") and the call failed. A
// number big enough to be epoch milliseconds is one; epoch seconds are refused, not guessed at.

const DURATION = /^(?:in\s+)?(?<n>\d+(?:\.\d+)?)\s*(?<unit>m|min|h|d|w)$/u
const UNIT: Readonly<Record<string, number>> = {
  m: 60_000,
  min: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}
const OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/u
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu
/** From here up a number is epoch milliseconds (Mar 1973 on); below, minutes from now. */
const EPOCH_MS = 1e11
/** Epoch seconds from 2001 to 5138: too big to be minutes anyone meant. */
const EPOCH_S = 1e9
/** Temporal.Instant's range, in ms either side of the epoch. */
const LIMIT_MS = 8.64e15

const fromNumber = (n: number, now: number) => {
  if (n >= EPOCH_MS) {
    return Math.trunc(n)
  }
  if (n >= EPOCH_S) {
    return new Error(
      `${n} looks like epoch seconds: give epoch milliseconds (${Math.trunc(n) * 1000}), a duration ("2h") or a time with its offset.`,
    )
  }
  return now + n * 60_000
}

/**
 * Epoch ms from a due time: epoch milliseconds, minutes from now (a small number), a duration
 * ("90m", "2h", "in 3d", "1w"), or an ISO time with its offset. An Error says what's wrong.
 */
export const dueOf = (given: string | number, now: number): number | Error => {
  const text = typeof given === "number" ? "" : given.trim()
  let ms: number | Error
  if (typeof given === "number") {
    ms = fromNumber(given, now)
  } else if (NUMBER.test(text)) {
    ms = fromNumber(Number(text), now)
  } else {
    const d = DURATION.exec(text)
    if (d?.groups) {
      ms = now + Number(d.groups.n) * (UNIT[d.groups.unit ?? "m"] ?? 60_000)
    } else if (OFFSET.test(text)) {
      const t = Date.parse(text)
      ms = Number.isNaN(t) ? new Error(`Can't read the time ${given}`) : t
    } else {
      ms = new Error(
        `${given} has no offset: it could be any hour. Give one (Z, -08:00) or a duration.`,
      )
    }
  }
  if (typeof ms === "number" && !(Number.isFinite(ms) && Math.abs(ms) <= LIMIT_MS)) {
    return new Error(
      `${given} is no time Switch can hold: give epoch ms, a duration or an ISO time.`,
    )
  }
  return ms
}
