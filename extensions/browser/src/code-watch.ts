// A code card in the user's queue is a fallback, never a handover: while it's up, the sources are
// still read, and a code that comes late goes into the page and closes the card by itself. One watch
// to a card; a repeat challenge, the user's own answer, or the card's end stops it.
import { findCode } from "./codes.ts"
import type { Caller, CodeSource } from "./codes.ts"

/** How often the sources are read while a card is up (ms). */
const EVERY = 5000

/** What putting a code in came to: signed in; refused, the page still asking; or the page moved on. */
export type Applied = "connected" | "refused" | "gone"

interface Watch {
  readonly sources: readonly CodeSource[]
  /** Epoch ms: only codes that came after it. */
  readonly since: number
  /** How long the card is up (ms). */
  readonly wait: number
  /** Whether the card is still this sign-in's to answer. */
  readonly open: () => boolean
  /** Puts a code in the page the card is for. */
  readonly apply: (code: string) => Promise<Applied>
  /** Takes a code that came as the watch was stopped, which its source won't give again. */
  readonly keep: (code: string) => void
  /** Closes the card: answered, or moot once its page is gone. */
  readonly close: (status: "done" | "dismissed") => Promise<void>
  readonly every?: number
  readonly caller?: Caller
  readonly sleep?: (ms: number) => Promise<unknown>
}

/** Reads on while a card is up; a refused code leaves the card and the watch for the next one. */
export const watchForCode = async ({
  sources,
  since,
  wait,
  open,
  apply,
  keep,
  close,
  every = EVERY,
  caller,
  sleep,
}: Watch): Promise<void> => {
  const until = Date.now() + wait
  while (open() && Date.now() < until) {
    const { code } = await findCode({
      sources,
      since,
      wait: until - Date.now(),
      every,
      going: open,
      ...(caller && { caller }),
      ...(sleep && { sleep }),
    })
    if (code === null) {
      return
    }
    if (!open()) {
      keep(code)
      return
    }
    const applied = await apply(code)
    if (applied !== "refused") {
      if (open()) {
        await close(applied === "connected" ? "done" : "dismissed")
      }
      return
    }
  }
}
