// What a caller asked for that can't be done as asked: its mistake to fix, never the extension failing.

/**
 * The caller's to resolve (a missing or invalid argument, an element that can't take the op, a script
 * of theirs that threw, a pick that names no one suggestion): throw this for it and `act` (`failure`)
 * or any other tool (`failureOf`) answers a refusal saying how to fix it, never an error filed against
 * the extension. What the extension's own work throws, a page script crashing or Chrome failing, stays an Error.
 */
export class CallerError extends Error {
  override readonly name: string = "CallerError"
}
