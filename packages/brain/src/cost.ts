// Only registered read names and fixed writer labels. Never SQL, arguments, event types or rows.
// Each tuple is count, total, p50, p95 and worst, in microseconds except count. Bound memory
// even under sustained load; combine counts and totals, not percentiles, across windows.
interface Window {
  readonly since: number
  readonly queue: number[]
  readonly run: number[]
  readonly total: number[]
}

const windows = new Map<string, Window>()
const summary = (times: number[]) => {
  times.sort((a, b) => a - b)
  const n = times.length
  return [
    n,
    times.reduce((a, b) => a + b, 0),
    times[Math.ceil(n / 2) - 1],
    times[Math.ceil(n * 0.95) - 1],
    times[n - 1],
  ]
}

const flush = (name: string, w: Window, now: number) => {
  windows.delete(name)
  console.warn(
    "brain cost " +
      JSON.stringify({
        name,
        at: Temporal.Now.instant().epochMilliseconds,
        spanMs: Math.round(now - w.since),
        queue: summary(w.queue),
        run: summary(w.run),
        total: summary(w.total),
      }),
  )
}

let next = 0

/** Completed operations. Total includes worker messaging and event-loop delay, not just queue + run. */
export const cost = (name: string, queue: number, run: number, total: number) => {
  const now = performance.now()
  let w = windows.get(name)
  if (w === undefined) {
    w = { since: now - total, queue: [], run: [], total: [] }
    windows.set(name, w)
  }
  w.queue.push(Math.round(queue * 1000))
  w.run.push(Math.round(run * 1000))
  w.total.push(Math.round(total * 1000))
  if (w.run.length >= 1024) {
    flush(name, w, now)
  }
  if (now >= next) {
    next = now + 5000
    for (const [key, window] of windows) {
      if (now - window.since >= 60000) {
        flush(key, window, now)
      }
    }
  }
}
