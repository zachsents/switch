// What a caller asked for that can't be done as asked: its mistake to fix, never the extension failing.
import { Rejected } from "switch-ext-kit"

/**
 * The caller's to resolve (a missing or invalid argument, an element that can't take the op, a script
 * of theirs that threw, a pick that names no one suggestion): throw this for it and `act` (`failure`)
 * or any other tool (`failureOf`) answers a refusal saying how to fix it, never an error filed against
 * the extension. What the extension's own work throws, a page script crashing or Chrome failing, stays an Error.
 */
export class CallerError extends Error {
  override readonly name: string = "CallerError"
}

/**
 * A tool's work, whose failure is told apart in this one place: what the caller asked wrong (a
 * missing or invalid argument, an element that can't take the op, a page it isn't on) is a refusal
 * (`check`) saying how to fix it, never an error filed against the extension; anything else the work
 * threw (the page script crashing, Chrome failing) stays an error, with its own message.
 */
export const failureOf = (e: unknown) => {
  if (e instanceof Rejected) {
    return e
  }
  if (e instanceof CallerError) {
    return new Rejected({ reason: e.message, check: true })
  }
  return e instanceof Error ? e : new Error(String(e))
}
