// What a caller asked for that can't be done as asked: its mistake to fix, never the extension failing.
import { Rejected } from "switch-ext-kit"

import { maskReleased } from "./released.ts"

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
    const reason = maskReleased(e.reason)
    return reason === e.reason
      ? e
      : new Rejected({ reason, ...(e.check !== undefined && { check: e.check }) })
  }
  if (e instanceof CallerError) {
    return new Rejected({ reason: maskReleased(e.message), check: true })
  }
  const error = e instanceof Error ? e : new Error(String(e))
  const message = maskReleased(error.message)
  return message === error.message ? error : new Error(message)
}
