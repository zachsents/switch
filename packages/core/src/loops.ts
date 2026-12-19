// Sleep loops running on a machine, as its host sees them: what closes a task's poll surprise once
// the loop it left is gone (supervise.ts). Each host lists every shell (or ssh) whose command line is a
// shell loop that sleeps (guard.ts's pattern) once a minute and sends the lot; the core records a
// machine's list when it changes, as `host.loops`. The supervisor matches a poll by its command's
// letters and digits, as a shell's quoting (`eval '…'`, ssh's joined words) changes nothing else.
import { defineEvent, EventId } from "@switch/brain"
import type { Incoming } from "@switch/brain"
import { Schema } from "effect"

import { LOOP } from "./guard.ts"

/** How often a host looks: a loop's surprise may wait this long to close. */
export const LOOPS_MS = 60_000

export const HostLoops = defineEvent(
  "host.loops",
  1,
  Schema.Struct({ machine: Schema.String, commands: Schema.Array(Schema.String) }),
)

export const loopsConfig = { events: [HostLoops], projections: [], commands: [] }

/** A shell, or ssh carrying one's words to another machine: what runs a loop given as text. */
const SHELL = /^(?:\S*\/)?-?(?:sh|bash|zsh|dash|ksh|ssh)\s/u
/** A command line kept to this: a shell's own preamble is short, its loop's words come next. */
const CHARS = 8000

/** The command lines of this machine's shells that loop with sleep; `ps` runs off the thread. */
export const runningLoops = async () => {
  const listed = await new Response(
    Bun.spawn(["ps", "-A", "-ww", "-o", "args="], { stdout: "pipe", stderr: "ignore" }).stdout,
  ).text()
  return listed
    .split("\n")
    .map((l) => l.trim().slice(0, CHARS))
    .filter((l) => SHELL.test(l) && LOOP.test(l))
    .toSorted()
}

/** A command's letters and digits: what a shell's quoting leaves alone. */
export const bare = (command: string) => command.replaceAll(/[^\p{L}\p{N}]/gu, "")

const last = new Map<string, string>()

/** A host's list as an event, when it differs from the one it sent before. */
export const loopsEvents = (machine: string, commands: readonly string[]): Incoming[] => {
  const key = JSON.stringify(commands)
  if (last.get(machine) === key) {
    return []
  }
  last.set(machine, key)
  return [
    {
      id: EventId.make(`host.loops:${machine}:${crypto.randomUUID()}`),
      type: HostLoops.type,
      source: `host:${machine}`,
      payload: { machine, commands },
    },
  ]
}
