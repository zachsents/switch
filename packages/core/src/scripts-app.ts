// The agent's tools for scripts (scripts.ts): set one, list them with a log, retire one.
import { getThread } from "@switch/agent"
import { Brain, defineRead, machines, spaceFor, ThreadId } from "@switch/brain"
import {
  Caller,
  defineApp,
  heavy,
  PERSONAL,
  refusal,
  Rejected,
  sshHeavy,
  tool,
} from "switch-ext-kit"
import { killRefusal, scriptKillsByName } from "switch-ext-kit/kills"
import { Effect, Schema } from "effect"

import { CoreConfig } from "./config.ts"
import { maintenance } from "./maintenance.ts"
import { Runtime } from "./runtime.ts"
import {
  getScript,
  listScripts,
  RetireScript,
  scriptId,
  ScriptPurpose,
  SetScript,
} from "./scripts.ts"
import type { Script } from "./scripts.ts"

const LINES = 50

/** A space by its id or name, else the asker's, else Home. */
const spaceRead = defineRead("core/scripts-app/space", spaceFor)
/** The machines' names. */
const machinesRead = defineRead("core/scripts-app/machines", (db) =>
  machines(db).map((m) => m.machine),
)
/** The login a thread's turns last ran on: `<machine>:<login>` on another machine, bare on the core's. */
const hostRead = defineRead(
  "core/scripts-app/host",
  (db, thread: string) => getThread(db, ThreadId.make(thread))?.host ?? null,
)

/**
 * The machine a script runs on when none is named: the one the asking work's turns run on, since
 * the paths it writes ($HOME/scratch/..., a worktree) are there; the core's own when unknown. On
 * Dec 10 and 11 two tasks on a Mac set scripts naming their own files and `#!/bin/zsh` without a
 * machine, and both died at once on the core's Linux machine.
 */
export const defaultMachine = (host: string | null, known: readonly string[], core: string) =>
  known.find((m) => host?.startsWith(`${m}:`) === true) ?? core

/** The scripts not retired, in a space or everywhere. */
const listRead = defineRead("core/scripts-app/list", (db, space: string | undefined) =>
  listScripts(db, space),
)
/** A script. */
const scriptRead = defineRead("core/scripts-app/script", getScript)

/** Where a script lives: the space given, else the asking work's, else Home. */
const spaceOf = (given: string | undefined) =>
  Effect.gen(function* resolving() {
    const brain = yield* Brain
    const caller = yield* Caller
    return yield* brain.read(spaceRead, given, caller.space)
  })

/**
 * Why a script with this run isn't set on `machine`, or null: it kills by name, refused as in a
 * turn's Bash command (in its own words, or in a script it runs, which its machine reads), or it
 * would fail there at once (script-vet.ts), so it's fixed before it runs and files an error. A host
 * that's offline or doesn't answer vets nothing.
 */
const unfit = (machine: string, run: string) =>
  Effect.gen(function* vetting() {
    const vetted = yield* (yield* Runtime).vet(machine, run)
    const named = scriptKillsByName(run, () => null) ?? vetted?.kills ?? null
    if (named !== null) {
      return killRefusal(named)
    }
    return vetted === null || vetted.problems.length === 0
      ? null
      : `Not set: it would fail on ${machine} at once. ${vetted.problems.join(". ")}. Fix it and set it again.`
  })

const shown = (s: Script) => ({
  name: s.name,
  space: s.space,
  machine: s.machine,
  status: s.status,
  restarts: s.restarts,
  ...(s.code !== null && { code: s.code }),
  setAt: new Date(s.setAt).toISOString(),
  ...(s.endedAt !== null && { endedAt: new Date(s.endedAt).toISOString() }),
})

export const scriptsApp = defineApp<Brain | Runtime | CoreConfig>({
  name: "scripts",
  version: "1",
  instructions:
    "Scripts Switch runs outside any turn, which fire events for watches: for waits on what nothing records.",
  tools: [
    tool(
      "set",
      {
        description: `Run a script outside any turn, on a machine (machine; by default the one this turn runs on, where its files are), for what nothing records: a port opening, a file appearing, a page changing, a command's result. It never holds a turn or a deploy.
- purpose: job for active one-shot work (a check, build or render), watch for a passive wait, timer or monitor, service for a persistent process. Only jobs show in Running.
- run: the script, sh unless it starts with #!. It's refused when the machine finds it would fail at once: a file it runs that's missing or not executable, or a shell script (its own or one it runs) that doesn't parse. So is one that kills by name (pkill, killall, a kill of what pgrep lists): keep each pid as it starts (\`cmd & P=$!\`) and kill that, or \`pkill -P $P\` for what it started.
- It fires an event with \`switch event <event> [json]\` (there even when the script sets its own PATH): recorded in this space as type <event>, source script, payload {stream: "scripts/<name>", script: <name>, space, data: <json>}. Watch it with expect's when: {"from": "events", "where": [{"field": "type", "op": "==", "value": "<event>"}, {"field": "payload.script", "op": "==", "value": "<name>"}]}.
- Ending on its own is the event script.ended, data {code, tail} (its exit code and last lines; a failure that printed nothing has a note saying so), the same way: watch that for a command's end. While your work is live its failure comes to you alone, so make it print why it fails. Exit 75 (EX_TEMPFAIL) when it should come back later (a guard refused for now): it ends without counting as a failure.
- A deploy or a host's restart leaves it running. After a reboot or a kill it's started again from the top (list shows restarts), so write it safe to rerun.
- It's retired with its work (a task dropped, its space archived), by retire, or replaced by setting the same name again.`,
        input: Schema.Struct({
          name: Schema.String,
          run: Schema.String,
          purpose: ScriptPurpose,
          machine: Schema.optionalKey(Schema.String),
          space: Schema.optionalKey(Schema.String),
        }),
      },
      (input) =>
        Effect.gen(function* setting() {
          const brain = yield* Brain
          const c = yield* CoreConfig
          const caller = yield* Caller
          const name = input.name.trim()
          if (name === "" || input.run.trim() === "") {
            return yield* new Rejected({ reason: "Give a name and the script to run" })
          }
          const unsafe = maintenance(input.run)
          if (unsafe !== null) {
            return yield* new Rejected({ reason: unsafe })
          }
          const known = yield* brain.read(machinesRead)
          const host = caller.thread === null ? null : yield* brain.read(hostRead, caller.thread)
          const machine = input.machine ?? defaultMachine(host, known, c.machine)
          if (!known.includes(machine)) {
            return yield* new Rejected({
              reason: `No machine ${machine}: ${known.join(", ")}`,
            })
          }
          // On the user's laptop, a script runs nothing heavy (laptop.ts); its own scripts are there.
          const there = (yield* (yield* Runtime).machines).machines.find(
            (m) => m.machine === machine,
          )
          const protectedCore = c.provides.includes("service-only")
          if (
            there?.provides.includes("service-only") === true ||
            (protectedCore &&
              (machine === c.machine ||
                sshHeavy(input.run, [c.machine], { read: () => null }) !== null))
          ) {
            return yield* new Rejected({
              reason:
                "Reserved for live services. Run agent scripts on a worker, never on the core, including over ssh.",
            })
          }
          const found =
            there?.provides.includes(PERSONAL) === true
              ? heavy(input.run, { read: () => null })
              : null
          if (found !== null) {
            return yield* new Rejected({ reason: refusal(`run ${found}`), check: true })
          }
          const wrong = yield* unfit(machine, input.run)
          if (wrong !== null) {
            return yield* new Rejected({ reason: wrong, check: true })
          }
          const space = yield* spaceOf(input.space)
          const id = scriptId(space, name)
          yield* brain.dispatch({
            id: crypto.randomUUID(),
            type: SetScript.type,
            source: "agent",
            payload: {
              id,
              name,
              space,
              ...(caller.thread !== null && { thread: caller.thread }),
              machine,
              run: input.run,
              purpose: input.purpose,
            },
          })
          return { name, space, machine }
        }),
    ),
    tool(
      "list",
      {
        description: `Scripts not retired (in space, when given): each one's machine, status (running, ended), restarts and exit code. With name, that one's script and the last lines of its output (lines, default ${LINES}).`,
        readOnly: true,
        input: Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          space: Schema.optionalKey(Schema.String),
          lines: Schema.optionalKey(Schema.Finite),
        }),
      },
      (input) =>
        Effect.gen(function* listing() {
          const brain = yield* Brain
          const runtime = yield* Runtime
          if (input.name === undefined) {
            const space = input.space === undefined ? undefined : yield* spaceOf(input.space)
            return (yield* brain.read(listRead, space)).map(shown)
          }
          const id = scriptId(yield* spaceOf(input.space), input.name.trim())
          const s = yield* brain.read(scriptRead, id)
          if (s === null || s.status === "retired") {
            return yield* new Rejected({ reason: `No script ${input.name}` })
          }
          const lines = Math.max(1, Math.round(input.lines ?? LINES))
          const log = yield* runtime.tail(s.machine, s.id, lines)
          return { ...shown(s), run: s.run, log: log ?? "No log" }
        }),
    ),
    tool(
      "retire",
      {
        description: "Stop a script and clear it, with its log.",
        input: Schema.Struct({ name: Schema.String, space: Schema.optionalKey(Schema.String) }),
      },
      (input) =>
        Effect.gen(function* retiring() {
          const brain = yield* Brain
          const id = scriptId(yield* spaceOf(input.space), input.name.trim())
          yield* brain.dispatch({
            id: crypto.randomUUID(),
            type: RetireScript.type,
            source: "agent",
            payload: { id, why: "asked" },
          })
          return { retired: input.name }
        }),
    ),
  ],
})
