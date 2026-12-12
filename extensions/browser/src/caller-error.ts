// What a caller asked for that can't be done as asked: its mistake to fix, never the extension failing.

/** The caller's to resolve (a script of theirs that threw, a pick that names no one suggestion): `act` answers it as a refusal. */
export class CallerError extends Error {
  override readonly name: string = "CallerError"
}
