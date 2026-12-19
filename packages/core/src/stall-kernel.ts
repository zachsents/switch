// A thread that keeps the last seconds of what the core's thread waited on in the kernel
// (kernel-waits.ts), and on each stall the core tells it of, logs what they show over it.
import { EVERY_MS, KEEP_MS, look, machine, summary } from "./kernel-waits.ts"
import type { Sample } from "./kernel-waits.ts"

const pid = Number(process.env.SWITCH_CORE_PID ?? process.pid)
const samples: Sample[] = []

setInterval(() => {
  const now = Date.now()
  const s = look(pid, pid, now)
  if (s !== null) {
    samples.push(s)
  }
  while ((samples[0]?.at ?? now) < now - KEEP_MS) {
    samples.shift()
  }
}, EVERY_MS)

globalThis.addEventListener("message", (event: MessageEvent<{ late: number; at: number }>) => {
  const { late, at } = event.data
  console.warn(
    `stall kernel ${JSON.stringify({ late, ...summary(samples, at - late, at), ...machine() })}`,
  )
})
