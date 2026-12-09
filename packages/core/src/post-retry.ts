// A POST from `switch event` or `switch error` to the core, carried across a core restart (a
// deploy's swap takes it down for seconds): tried again, waiting longer each time, while the core
// can't be reached or answers that it's unavailable (502, 503, 504), up to RETRY_FOR_MS in all.
// Any other answer is final: a refusal (4xx) won't change by asking again.

/** How long it keeps trying through a core that's down. */
export const RETRY_FOR_MS = 60_000

const UNAVAILABLE = new Set([502, 503, 504])

export interface Tries {
  /** In all, from the first try (default RETRY_FOR_MS). */
  readonly forMs?: number
  /** The first wait; each next one doubles, to at most 5 s (default 500 ms). */
  readonly firstWaitMs?: number
  readonly fetch?: (url: URL, init: RequestInit) => Promise<Response>
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
}

const fetchCore = async (u: URL, i: RequestInit) => {
  const res = await fetch(u, i)
  return res
}
const sleepFor = async (ms: number) => {
  await Bun.sleep(ms)
}

/** The core's answer, or the Error from the last try once it stopped trying. */
export const postRetrying = async (
  url: URL,
  init: RequestInit,
  t: Tries = {},
): Promise<Response | Error> => {
  const doFetch = t.fetch ?? fetchCore
  const sleep = t.sleep ?? sleepFor
  const now = t.now ?? Date.now
  const until = now() + (t.forMs ?? RETRY_FOR_MS)
  let wait = t.firstWaitMs ?? 500
  // gap-filler: the core is down mid-swap and nothing signals its return; tries back off
  // from 500 ms to 5 s and stop after a minute.
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- each try waits on the one before
    const res = await doFetch(url, init).catch((error: unknown) => new Error(String(error)))
    const again = res instanceof Error || UNAVAILABLE.has(res.status)
    if (!again) {
      return res
    }
    const left = until - now()
    if (left <= 0) {
      return res instanceof Error ? res : new Error(`The core answered ${String(res.status)}`)
    }
    // oxlint-disable-next-line no-await-in-loop -- the wait between tries
    await sleep(Math.min(wait, left))
    wait = Math.min(wait * 2, 5000)
  }
}
