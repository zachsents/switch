// On the user's own laptop (its host provides `personal`), this extension doesn't drive its apps,
// open things in front of the user or run heavy commands for the agent, unless the call carries
// `person_asked`: the user's words asking for exactly that on this Mac. Ported from Switchboard's
// macOS appendage (personal.rs).
import path from "node:path"
import { Schema } from "effect"

import { asked, heavy, PERSON_ASKED, personal, refusal, Rejected, standIns } from "switch-ext-kit"
import { killRefusal, killsByName } from "./kills.ts"
import { SLEEP_LOOP, sleepLoop } from "./poll.ts"

export const here = personal()

export const askedField = {
  [PERSON_ASKED]: Schema.optionalKey(Schema.String),
}

/** A guarded tool's description, with what it refuses on the laptop. */
export const marked = (description: string, what = "it"): string =>
  here
    ? `${description} This Mac is the user's own laptop: ${what} refused unless they asked for exactly that here (${PERSON_ASKED}: their words, and when).`
    : description

/** Fails, saying where to do it instead, when `what` may not run here. */
export const guard = (what: string, input: Readonly<Record<string, unknown>>): void => {
  if (here && !asked(input[PERSON_ASKED])) {
    throw new Rejected({ reason: refusal(what), check: true })
  }
}

/**
 * Fails when an exec's command kills by name or is a loop that sleeps, on every Mac, as the core's
 * hook refuses them in a turn's Bash command (switch-ext-kit's kills and poll: on Dec 19 a task
 * polled a Mac through exec, past the hook), or is heavy here; else the command to run, with the
 * stand-ins first on its PATH after the login profile has set it, so a script's builds and encodes
 * refuse too. The user's asking doesn't let a kill by name through: by its pid does the same.
 */
export const guardExec = (
  command: string,
  cwd: string,
  input: Readonly<Record<string, unknown>>,
  laptop = here,
): string => {
  const named = killsByName(command, cwd)
  if (named !== null) {
    throw new Rejected({ reason: killRefusal(named), check: true })
  }
  if (asked(input[PERSON_ASKED])) {
    return command
  }
  if (sleepLoop(command, cwd)) {
    throw new Rejected({ reason: SLEEP_LOOP, check: true })
  }
  if (!laptop) {
    return command
  }
  const found = heavy(command, { cwd })
  if (found !== null) {
    throw new Rejected({ reason: refusal(`run ${found}`), check: true })
  }
  const dir = standIns(path.join(process.cwd(), "laptop-guard"))
  return `export PATH='${dir.replaceAll("'", "'\\''")}':"$PATH"\n${command}`
}
