// Long text redacted on a thread of its own. A tool's result of 3.6 million characters (a query of
// every turn's opening) took the core's thread 2 s to redact, and one of 1.4 million 1.3 s (Dec 22
// 00:36:35, 00:37:02): every shape is looked for all through it. Each ask goes with what the core
// knows secrets by when that has changed, so a secret learned a moment before is redacted there too.
// Short text is done here, sooner than it could be sent; so is all of it when there's no such thread
// or it fails: what's asked always comes back redacted.
import { knowledge, redact, redactRecord, redactValue, takeKnowledge } from "./redact.ts"
import type { Knowledge } from "./redact.ts"

/** Text this long is redacted there: some 30 ms here. */
const LONG = 32_000

type Ask =
  | { readonly kind: "know"; readonly known: Knowledge }
  | { readonly kind: "redact"; readonly id: number; readonly value: unknown }

interface Answer {
  readonly id: number
  readonly value: unknown
}

const answer = (a: Answer) => {
  postMessage(a)
}

/** The redacting thread's loop; its entry calls it. One that throws ends it, and the core redacts. */
export const serveRedactions = () => {
  globalThis.addEventListener("message", (event: MessageEvent<Ask>) => {
    const ask = event.data
    if (ask.kind === "know") {
      takeKnowledge(ask.known)
    } else {
      answer({ id: ask.id, value: redactValue(ask.value) })
    }
  })
}

/** The core's side of the thread, started at its first ask and again after it ends. */
const makeRedactor = (start: () => Worker) => {
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  let worker: Worker | null = null
  let told = -1
  let next = 0
  const ended = (w: Worker, why: string) => {
    if (worker === w) {
      worker = null
      for (const p of pending.values()) {
        p.reject(new Error(why))
      }
      pending.clear()
    }
  }
  const launch = () => {
    const w = start()
    worker = w
    told = -1
    w.addEventListener("message", (event: MessageEvent<Answer>) => {
      pending.get(event.data.id)?.resolve(event.data.value)
      pending.delete(event.data.id)
    })
    w.addEventListener("error", (event: ErrorEvent) => {
      ended(w, event.message)
      w.terminate()
    })
    w.addEventListener("close", () => {
      ended(w, "it stopped")
    })
    return w
  }
  return {
    ask: async (value: unknown): Promise<unknown> => {
      const w = worker ?? launch()
      const known = knowledge()
      if (known.learned !== told) {
        w.postMessage({ kind: "know", known } satisfies Ask)
        told = known.learned
      }
      next += 1
      const answered = Promise.withResolvers<unknown>()
      pending.set(next, answered)
      w.postMessage({ kind: "redact", id: next, value } satisfies Ask)
      return await answered.promise
    },
    close: () => {
      const w = worker
      if (w !== null) {
        ended(w, "it was closed")
        w.terminate()
      }
    },
  }
}

let elsewhere: ReturnType<typeof makeRedactor> | null = null

/** Long text goes to the thread `start` gives from here on, until the function returned is called. */
export const redactElsewhere = (start: () => Worker) => {
  const made = makeRedactor(start)
  elsewhere = made
  return () => {
    if (elsewhere === made) {
      elsewhere = null
    }
    made.close()
  }
}

/** Redacted there, or null when it couldn't be. */
const there = async (value: unknown) => {
  try {
    return (await elsewhere?.ask(value)) ?? null
  } catch (error) {
    console.warn(`Redacting on the core's thread: ${String(error)}`)
    return null
  }
}

/** `redact`, long text with the thread free. */
export const redactingText = async (text: string): Promise<string> => {
  const done = text.length < LONG ? null : await there(text)
  return typeof done === "string" ? done : redact(text)
}

/** How much text a value holds, counted no further than LONG. */
const textIn = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length
  }
  let n = 0
  if (typeof value === "object" && value !== null) {
    for (const x of Object.values(value)) {
      n += textIn(x)
      if (n >= LONG) {
        break
      }
    }
  }
  return n
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** `redactRecord`, one that holds long text with the thread free. */
export const redactingRecord = async (record: object): Promise<Record<string, unknown>> => {
  const done = textIn(record) < LONG ? null : await there(record)
  return isRecord(done) ? done : redactRecord(record)
}
