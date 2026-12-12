// The caller's own script threw on the page: its mistake to fix, never the extension failing.
import { CallerError } from "./caller-error.ts"

/** A caller's script (act's js) threw on the page: `act` answers it as a refusal. */
export class ScriptError extends CallerError {
  override readonly name = "ScriptError"
}
