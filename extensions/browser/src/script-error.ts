// The caller's own script threw on the page: its mistake to fix, never the extension failing.

/** A caller's script (act's js) threw on the page: `act` answers it as a refusal. */
export class ScriptError extends Error {
  override readonly name = "ScriptError"
}
