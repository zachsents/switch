// On another Mac, a simulator's boot is held back while the Mac is busy, and a turn's release build
// while a simulator is up (sim-gate.ts), and
// on one whose config provides `no-builds` (where the deploy builds), an agent's cargo builds are
// refused: the hook reads the turn's command line, a `cargo` stand-in catches a script's, both only
// for a process carrying the agent's mark (SWITCH_WORK), so the deploy's lanes, which carry none
// (scripts/hook.sh), build as ever. On Dec 3 a task ran some twenty debug builds there by hand,
// a rule in its context notwithstanding.
// On the user's own laptop (its config provides `personal`), what keeps an agent turn's own shell
// off heavy work, ported from Switchboard's `sb guard`: a PreToolUse hook (`switch guard`) that
// refuses a shell command running builds, tests, Blender, encoders or simulators, following its
// variables, `sh -c`, `eval` and scripts, saying where to run it instead; and PATH stand-ins, put
// first before each shell command, for what a script runs deeper down. A command led by
// PERSON_ASKED='<the user's words>' runs.
import path from "node:path"
import type { Guard } from "@switch/agent"
import { writeFileAtomic } from "@switch/brain/files"
import {
  buildRefusal,
  cargoBuild,
  cargoStandIn,
  heavy,
  NO_BUILDS,
  PERSONAL,
  refusal,
  standIns,
} from "switch-ext-kit"
import { Option, Schema } from "effect"

import { simGate } from "./sim-gate.ts"

const compiled = Bun.main.startsWith("/$bunfs/")

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

// Sourced before each shell command: `bin` first on PATH, however the shell's PATH was changed.
const envFileOf = (root: string, bin: string) => {
  const envFile = path.join(root, "env.sh")
  writeFileAtomic(envFile, `export PATH=${quote(bin)}:"$PATH"\n`)
  return envFile
}

/**
 * This machine's guard, made under `dir`: on the user's laptop, all heavy work refused; on another
 * Mac, a simulator boots only once the Mac has eased (sim-gate.ts), and where it provides
 * `no-builds`, an agent's cargo builds are refused.
 */
export const guardOf = (
  dir: string,
  provides: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Guard | undefined => {
  if (provides.includes(PERSONAL)) {
    const root = path.join(dir, "laptop-guard")
    const bin = standIns(path.join(root, "bin"))
    const self = compiled ? [process.execPath] : [process.execPath, Bun.main]
    return { hook: [...self, "guard"].map(quote).join(" "), bin, envFile: envFileOf(root, bin) }
  }
  if (platform !== "darwin") {
    return undefined
  }
  const root = path.join(dir, "sim-gate")
  const noBuilds = provides.includes(NO_BUILDS)
  const bin = simGate(path.join(root, "bin"), !noBuilds)
  if (noBuilds) {
    cargoStandIn(bin, true)
  }
  const self = compiled ? [process.execPath] : [process.execPath, Bun.main]
  return {
    ...(noBuilds && { hook: [...self, "guard", "--no-builds"].map(quote).join(" ") }),
    bin,
    envFile: envFileOf(root, bin),
  }
}

/** Its hook in Claude Code's settings, naming the machines to run heavy work on instead. */
export const guardHook = (hook: string, elsewhere: readonly string[]) => ({
  matcher: "Bash",
  hooks: [
    {
      type: "command",
      command: elsewhere.length > 0 ? `${hook} ${quote(elsewhere.join(","))}` : hook,
      timeout: 10,
    },
  ],
})

const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tool_name: Schema.String,
      tool_input: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
      cwd: Schema.optionalKey(Schema.String),
    }),
  ),
)

/** `switch guard [machines]`: a PreToolUse hook's answer, on stdout. */
export const guard = async () => {
  const input = decodeInput(await Bun.stdin.text())
  if (Option.isNone(input) || input.value.tool_name !== "Bash") {
    return
  }
  const { command } = input.value.tool_input
  if (process.argv[3] === "--no-builds") {
    const built =
      command === undefined || (process.env.SWITCH_WORK ?? "") === ""
        ? null
        : cargoBuild(command, input.value.cwd === undefined ? {} : { cwd: input.value.cwd })
    if (built !== null) {
      deny(buildRefusal(`run ${built}`))
    }
    return
  }
  const found =
    command === undefined
      ? null
      : heavy(command, input.value.cwd === undefined ? {} : { cwd: input.value.cwd })
  if (found === null) {
    return
  }
  const elsewhere = (process.argv[3] ?? "").split(",").filter((m) => m !== "")
  deny(refusal(`run ${found}`, elsewhere))
}

const deny = (why: string) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: why,
      },
    }),
  )
}
