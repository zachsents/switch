// After a stall, sample only until the next one or the end of a short window.
// Bound cost even on a constantly busy core. Never keep paths, arguments or raw stacks.
import { profile } from "bun:jsc"

export const stallSampler = () => {
  let remaining = 4
  let finish: ((ms: number) => void) | undefined
  const capture = async () => {
    const started = performance.now()
    let late = 0
    const result = await profile(
      () =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30000)
          finish = (ms) => {
            late = ms
            clearTimeout(timer)
            resolve()
          }
        }),
      50000,
    )
    finish = undefined
    const elapsed = Math.round(performance.now() - started)
    const traces = result.stackTraces.traces
    const counts = new Map<string, number>()
    // At most the last stall's worth of samples. Sampling can miss native work.
    for (const trace of traces.slice(-Math.ceil((late || elapsed) / 50))) {
      const stack = trace.frames
        .slice(0, 12)
        .map((f) => {
          const name = /^[a-zA-Z_$][a-zA-Z0-9_$]{0,47}$/u.test(f.name) ? f.name : "?"
          return f.line === 4294967295 ? name : `${name}:${f.line}`
        })
        .join("/")
      counts.set(stack, (counts.get(stack) ?? 0) + 1)
    }
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 6)
    console.warn("loop sample " + JSON.stringify({ elapsed, late, samples: traces.length, top }))
  }
  return (ms: number) => {
    if (finish !== undefined) {
      finish(ms)
    } else if (remaining > 0) {
      remaining -= 1
      void capture().catch(() => {
        remaining = 0
        finish = undefined
        console.warn("Loop sampling unavailable")
      })
    }
  }
}
