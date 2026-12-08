// What changes on this Mac as macOS says it, through the hands helper's "follow" (hands-source.ts):
// the app in front, its window and title, the lock, idle and back, the prompters' windows, the
// power source. Each watch listens for the kinds it cares about and looks when one comes, instead
// of looking on a clock. The helper runs as long as this process does, started again once it ends.
import { helper } from "./hands.ts"

interface Listener {
  readonly wanted: ReadonlySet<string>
  readonly kinds: Set<string>
  wake: (() => void) | null
}

const listeners = new Set<Listener>()
let running = false
let startedAt = 0
let failing: string | null = null
const AGAIN_MS = 10_000

const poke = (kinds: readonly string[]) => {
  for (const l of listeners) {
    const hit = kinds.filter((k) => l.wanted.has(k))
    if (hit.length > 0) {
      for (const k of hit) {
        l.kinds.add(k)
      }
      l.wake?.()
    }
  }
}

const parse: (json: string) => unknown = JSON.parse

const kindsOf = (line: string) => {
  try {
    const v = parse(line)
    if (typeof v === "object" && v !== null && "what" in v && Array.isArray(v.what)) {
      return v.what.map(String)
    }
  } catch {
    // A line that isn't JSON says nothing.
  }
  return []
}

const run = async (idleS: number) => {
  const bin = await helper()
  // Its standard input stays open while this process lives; it exits when that closes.
  const proc = Bun.spawn([bin, "follow", JSON.stringify({ idle: idleS })], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  })
  let rest = ""
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    rest += chunk
    const lines = rest.split("\n")
    rest = lines.pop() ?? ""
    for (const line of lines) {
      failing = null
      poke(kindsOf(line))
    }
  }
  const code = await proc.exited
  throw new Error(`follow exited ${code}`)
}

const keep = async (idleS: number) => {
  try {
    await run(idleS)
  } catch (error) {
    failing = error instanceof Error ? error.message : String(error)
  }
  running = false
  poke(["ended"])
}

const start = (idleS: number) => {
  if (running) {
    return
  }
  running = true
  startedAt = Date.now()
  void keep(idleS)
}

/**
 * A listener for these kinds: each call (re)starts the helper if it isn't running (not sooner than
 * ten seconds after its last start), then waits for one of them, or `ms` at most, and says which
 * came and what's wrong with following, if anything.
 */
export const listen = (wanted: readonly string[], idleS: number) => {
  const l: Listener = {
    wanted: new Set([...wanted, "start", "ended"]),
    kinds: new Set(),
    wake: null,
  }
  listeners.add(l)
  return async (ms: number) => {
    const since = Date.now() - startedAt
    if (!running && since >= AGAIN_MS) {
      start(idleS)
    }
    const limit = running ? ms : Math.min(ms, AGAIN_MS - since)
    if (l.kinds.size === 0) {
      const woken = Promise.withResolvers<null>()
      const timer = setTimeout(
        () => {
          woken.resolve(null)
        },
        Math.max(0, limit),
      )
      l.wake = () => {
        woken.resolve(null)
      }
      await woken.promise
      clearTimeout(timer)
      l.wake = null
    }
    const came = [...l.kinds]
    l.kinds.clear()
    return { came, failing }
  }
}
