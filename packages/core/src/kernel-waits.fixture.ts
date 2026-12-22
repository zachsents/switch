// The kernel waits test's other thread: half a second of looks at the process's main thread, as
// stall-kernel.ts takes them, then what each saw it doing.
import { look } from "./kernel-waits.ts"

const seen: string[] = []
for (let i = 0; i < 25; i += 1) {
  seen.push(look(process.pid, process.pid, 1)?.doing ?? "unseen")
  Bun.sleepSync(20)
}
postMessage(seen.join(","))
