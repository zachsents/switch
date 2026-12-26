// On every machine that runs turns but Windows, an agent's delete or move away of the disk's root, a
// folder at its top, the home folder or a folder directly in it is refused: by PATH stand-ins for
// rm, mv, find, rsync and trash that check what each target expanded to, and by the hook for what
// calls them past the stand-ins (switch-ext-kit's wipe.ts). On Dec 7 a turn's `rm -rf "$PWD"`,
// after a `cd` that never ran, deleted most of a home folder.
// On another Mac, a simulator's boot is held back while the Mac is busy, and a turn's release build
// while a simulator is up (sim-gate.ts), and
// on one whose config provides `no-builds` (where the deploy builds), an agent's cargo builds are
// refused: the hook reads the turn's command line, a `cargo` stand-in catches a script's, both only
// for a process carrying the agent's mark (SWITCH_WORK), so the deploy's lanes, which carry none
// (scripts/deploy.sh), build as ever. On Dec 3 a task ran some twenty debug builds there by hand,
// a rule in its context notwithstanding.
// On the user's own laptop (its config provides `personal`), what keeps an agent turn's own shell
// off heavy work, ported from Switchboard's `sb guard`: a PreToolUse hook (`switch guard`) that
// refuses a shell command running builds, tests, Blender, encoders or simulators, following its
// variables, `sh -c`, `eval` and scripts, saying where to run it instead; and PATH stand-ins, put
// first before each shell command, for what a script runs deeper down. A command led by
// PERSON_ASKED='<the user's words>' runs. On every machine, the hook also refuses what an agent
// runs over ssh on a laptop that's heavy (`--laptops=`): on Dec 10 a task on the Mac mini built
// the desktop app for an hour over ssh on the laptop, where no guard saw it. The laptop's hosts
// jobs and scripts refuse heavy work as its exec does (hosts' app.ts, scripts-app.ts).
// On every machine, an agent's shell loop that sleeps (`while`/`until` … `sleep` … `done`, over ssh
// or in `sh -c` too) is refused, pointing at a watch instead: on Dec 8, with the rule in every
// task's context, three tasks still each wrote a loop over deploy.log within minutes. A script file
// the command runs (`sh w.sh`, `nohup ./w.sh &`, `. w.sh`) is read too, whether written by the same
// command's heredoc or already on the disk; only a repository's own tracked script runs, as its
// waits are bounded and reviewed. A script set through scripts_set isn't a shell command, and stays
// allowed.
// On every machine, an agent's heavy work over ssh on a machine that only serves (`service-only`,
// the core's) is refused, by any name ssh reaches it by (service.ts): by the hook, and by the ssh
// stand-in in a turn's shell and a script's, which read the machines from a file the core keeps
// on each host (guard-machines.json). On a Mac, a Claude Code session the user starts themselves,
// carrying no mark, has the same hook too (`--standalone`, in ~/.claude/settings.json), as on Dec 13
// one stopped what it shouldn't have over ssh; their own terminal's ssh stays as it is. Until then
// a guard made by hand outside the repository did this, and refused the backup pull's timestamp.
// On every machine, an agent's kill by name is refused (switch-ext-kit's kills.ts): a pkill or
// killall given a name, or a kill given what pgrep or ps lists in the same command. On Dec 11 and
// Dec 21 one meant for a task's own process ended every extension on a Mac, or cut its host off from
// them.
// What Claude Code itself asks approval for, which no one can give in a turn, is answered by the same
// command as its PermissionRequest hook (`--permit`): permit.ts says what may run.
import { existsSync, lstatSync, mkdirSync } from "node:fs"
import os from "node:os"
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
  sshHeavy,
  sshRefusal,
  standIns,
} from "switch-ext-kit/laptop"
import { killRefusal, killsByName } from "switch-ext-kit/kills"
import { allowed, wipeRefusal, wipes, wipeStandIns } from "switch-ext-kit/wipe"
import { SLEEP_LOOP, sleepLoop, textOf } from "switch-ext-kit/poll"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"

import { BUDGET_MS } from "./budget.ts"
import { maintenance } from "./maintenance.ts"
import { beganAt, permitRefusal } from "./permit.ts"
import { simGate } from "./sim-gate.ts"
import { compiled } from "./self.ts"
import { serviceRefusal, sshArgvRefusal } from "./service.ts"

// What reads a command for a loop that sleeps, one source for this hook and the macOS exec.
export { LOOP, SLEEP_LOOP, sleepLoop, sleeps } from "switch-ext-kit/poll"

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

/** Where a host keeps the machines its guard keeps heavy work over ssh off, as the core sends them. */
export const machinesFileOf = (dir: string) => path.join(dir, "guard-machines.json")

const GuardMachines = Schema.Struct({
  kept: Schema.Array(Schema.String),
  services: Schema.Array(Schema.String),
})
const decodeMachines = Schema.decodeUnknownOption(Schema.fromJsonString(GuardMachines))

/** The machines in `file` (machinesFileOf), none when it's missing or unreadable. */
export const readMachines = (file: string | undefined) => {
  const text = file === undefined || file === "" ? null : textOf(file)
  const found = text === null ? Option.none() : decodeMachines(text)
  return Option.isSome(found) ? found.value : { kept: [], services: [] }
}

const selfWords = () => (compiled ? [process.execPath] : [process.execPath, Bun.main])

/**
 * In `bin`, the stand-in for `program` that rechecks an agent's call of it after expansion, even
 * when a script runs it or the provider has no hook: one that stops the core or bulk-writes the
 * brain; for ssh, given the host's `machines` file, too, heavy work on a machine that only serves
 * (service.ts). Written in place of what was there, a link to a guard made by hand too.
 */
export const standIn = (bin: string, program: string, machines?: string) => {
  const ssh = program === "ssh" && machines !== undefined
  const self = [
    ...(ssh ? [`SWITCH_GUARD_MACHINES=${quote(machines ?? "")}`] : []),
    ...selfWords().map(quote),
  ].join(" ")
  // Every ssh call, once the host has machines to keep heavy work off.
  const services = ssh
    ? `
    *) if [ -s ${quote(machines ?? "")} ]; then ${self} guard --argv ssh "$@" || exit 1; fi ;;`
    : ""
  writeFileAtomic(
    path.join(bin, program),
    `#!/bin/sh
if [ -n "$SWITCH_WORK" ]; then
  case "$*" in
    *switch-core*|*ax.switch.core*|*brain.db*) ${self} guard --argv ${program} "$@" || exit 1 ;;${services}
  esac
fi
PATH=$(printf '%s' "$PATH" | tr ':' '\n' | grep -vxF ${quote(bin)} | paste -sd: -)
export PATH
exec ${program} "$@"
`,
    { mode: 0o755 },
  )
}

// Sourced before each shell command: `bin` first on PATH, however the shell's PATH was changed.
const envFileOf = (root: string, bin: string, machines: string) => {
  for (const program of ["ssh", "systemctl", "launchctl", "sqlite3"]) {
    if (program === "systemctl" && process.platform !== "linux") {
      continue
    }
    if (program === "launchctl" && process.platform !== "darwin") {
      continue
    }
    standIn(bin, program, machines)
  }
  const envFile = path.join(root, "env.sh")
  writeFileAtomic(envFile, `export PATH=${quote(bin)}:"$PATH"\n`)
  return envFile
}

/** Where a machine lists the folders an agent may delete whole though `kept` protects them. */
export const allowFileOf = (dir: string) => path.join(dir, "delete-allow")

/**
 * This machine's guard, made under `dir`: on every machine but Windows, a delete or move away of
 * the disk's root, a folder at its top, the home folder or a folder directly in it refused
 * (switch-ext-kit's wipe.ts: PATH stand-ins and the hook); on the user's laptop, all heavy work
 * refused too; on another Mac, a simulator boots only once the Mac has eased (sim-gate.ts), and
 * where it provides `no-builds`, an agent's cargo builds are refused.
 */
export const guardOf = (
  dir: string,
  provides: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Guard | undefined => {
  if (platform === "win32") {
    return undefined
  }
  const allow = allowFileOf(dir)
  const self = compiled ? [process.execPath] : [process.execPath, Bun.main]
  const hookOf = (...args: string[]) =>
    [...self, "guard", `--allow=${allow}`, ...args].map(quote).join(" ")
  if (provides.includes(PERSONAL)) {
    const root = path.join(dir, "laptop-guard")
    const bin = wipeStandIns(standIns(path.join(root, "bin")), allow)
    return { hook: hookOf(), bin, envFile: envFileOf(root, bin, machinesFileOf(dir)) }
  }
  if (platform !== "darwin") {
    const root = path.join(dir, "wipe-guard")
    const bin = wipeStandIns(path.join(root, "bin"), allow)
    return { hook: hookOf("--wipes"), bin, envFile: envFileOf(root, bin, machinesFileOf(dir)) }
  }
  const root = path.join(dir, "sim-gate")
  const noBuilds = provides.includes(NO_BUILDS)
  const bin = simGate(path.join(root, "bin"), !noBuilds)
  if (noBuilds) {
    cargoStandIn(bin, true)
  }
  wipeStandIns(bin, allow)
  return {
    hook: hookOf(noBuilds ? "--no-builds" : "--wipes"),
    bin,
    envFile: envFileOf(root, bin, machinesFileOf(dir)),
  }
}

/**
 * Its hook in Claude Code's settings, naming the machines to run heavy work on instead, the user's
 * laptops (`--laptops=`), what an agent runs there over ssh refused as on them, and the machines
 * that only serve (`--services=`), by every name ssh reaches them by: last, which an older host's
 * guard passes over.
 */
export const guardHook = (
  hook: string,
  elsewhere: readonly string[],
  laptops: readonly string[] = [],
  services: readonly string[] = [],
) => {
  const words = [hook]
  if (elsewhere.length > 0) {
    words.push(quote(elsewhere.join(",")))
  }
  if (laptops.length > 0) {
    words.push(quote(`--laptops=${laptops.join(",")}`))
  }
  if (services.length > 0) {
    words.push(quote(`--services=${services.join(",")}`))
  }
  return {
    matcher: "Bash",
    hooks: [{ type: "command", command: words.join(" "), timeout: 10 }],
  }
}

/**
 * The hook that answers Claude Code when it asks approval for a shell command (permit.ts). An older
 * host's guard passes over the flag and says nothing it hears, so the command stays refused there.
 */
export const permitHook = (hook: string) => ({
  matcher: "Bash",
  hooks: [{ type: "command", command: `${hook} --permit`, timeout: 10 }],
})

const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tool_name: Schema.String,
      tool_input: Schema.Struct({ command: Schema.optionalKey(Schema.String) }),
      cwd: Schema.optionalKey(Schema.String),
      transcript_path: Schema.optionalKey(Schema.String),
    }),
  ),
)

/**
 * `switch guard --allow=<file> [--permit] [--no-builds | --wipes] [machines] [--laptops=<machines>]
 * [--services=<names>]`: a
 * PreToolUse hook's answer, on stdout. Every mode refuses a delete of what `kept` protects, and an
 * agent's heavy work over ssh on a laptop; `--no-builds` refuses an agent's cargo builds too, and
 * on the laptop (machines, or nothing), all heavy work.
 */
export const guard = async () => {
  if (process.argv[3] === "--argv") {
    const [program = "", ...rest] = process.argv.slice(4)
    const { services } = readMachines(process.env.SWITCH_GUARD_MACHINES)
    const why =
      maintenance([program, ...rest].join(" ")) ??
      (program === "ssh" ? sshArgvRefusal(rest, services) : null)
    if (why !== null) {
      console.error(why)
      process.exitCode = 1
    }
    return
  }
  const raw = await Bun.stdin.text()
  const input = decodeInput(raw)
  if (Option.isNone(input) || input.value.tool_name !== "Bash") {
    return
  }
  const { command } = input.value.tool_input
  if (command === undefined) {
    return
  }
  const cwd = input.value.cwd === undefined ? {} : { cwd: input.value.cwd }
  const args = process.argv.slice(3)
  if (args.includes("--permit")) {
    permit(command, input.value)
    return
  }
  if (args.includes("--standalone")) {
    const why = standaloneRefusal(command, args, cwd)
    if (why !== null) {
      deny(why)
    }
    return
  }
  const allowFile = args.find((a) => a.startsWith("--allow="))?.slice("--allow=".length)
  const wiped = wipes(command, { ...cwd, allow: allowed(allowFile) })
  if (wiped !== null) {
    deny(wipeRefusal(wiped.program, wiped.why, allowFile))
    return
  }
  if (sleepLoop(command, input.value.cwd)) {
    deny(SLEEP_LOOP)
    return
  }
  const named = killsByName(command, input.value.cwd)
  if (named !== null) {
    deny(killRefusal(named))
    return
  }
  const why = heavyRefusal(command, args, cwd)
  if (why !== null) {
    deny(why)
    return
  }
  paced(raw, process.env.SWITCH_WORK ?? "")
}

/**
 * In a session the user started themselves (`--standalone`, no mark), why its command is refused:
 * only what it runs over ssh on a laptop or a machine that only serves (`--machines=`, the host's
 * file), and a stop of the core or a bulk write of the brain. Nothing else of the turns' guard.
 */
export const standaloneRefusal = (
  command: string,
  args: readonly string[],
  cwd: { cwd?: string },
) => {
  const file = args.find((a) => a.startsWith("--machines="))?.slice("--machines=".length)
  const { kept, services } = readMachines(file)
  const remote = sshHeavy(command, kept, cwd)
  return (
    maintenance(command) ??
    serviceRefusal(command, services) ??
    (remote === null ? null : sshRefusal(`run ${remote}`))
  )
}

/**
 * The entry in Claude Code's user settings (`settings`, ~/.claude/settings.json's) that gives a
 * session the user starts themselves the standalone hook, in place of one an older host put there;
 * its other entries are kept. Null when the settings can't be read as an object, or already have it.
 */
export const withStandalone = (settings: string | null, dir: string): string | null => {
  let parsed: unknown = {}
  try {
    parsed = settings === null || settings.trim() === "" ? {} : JSON.parse(settings)
  } catch {
    return null
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const command = [...selfWords(), "guard", "--standalone", `--machines=${machinesFileOf(dir)}`]
    .map(quote)
    .join(" ")
  const all: Record<string, unknown> = Object.fromEntries(Object.entries(parsed))
  const hooks: Record<string, unknown> =
    typeof all.hooks === "object" && all.hooks !== null && !Array.isArray(all.hooks)
      ? Object.fromEntries(Object.entries(all.hooks))
      : {}
  const pre: unknown = hooks.PreToolUse
  const before: unknown[] = Array.isArray(pre) ? pre.map((e: unknown) => e) : []
  const entry = { matcher: "Bash", hooks: [{ type: "command", command, timeout: 10 }] }
  if (before.some((e) => JSON.stringify(e) === JSON.stringify(entry))) {
    return null
  }
  const PreToolUse = [...before.map(without).filter((g) => g !== null), entry]
  return `${JSON.stringify({ ...all, hooks: { ...hooks, PreToolUse } }, null, 2)}\n`
}

/** Whether a hook is the standalone guard, as any host's release wrote it: `<switch> guard --standalone …`. */
const ours = (hook: unknown) =>
  typeof hook === "object" &&
  hook !== null &&
  "command" in hook &&
  typeof hook.command === "string" &&
  /^'[^']*' (?:'[^']*' )?'guard' '--standalone' /u.test(hook.command)

/**
 * A settings group without the standalone guard's hook, or null when that was all it held; any
 * other hook in it stays.
 */
const without = (group: unknown): unknown => {
  if (
    typeof group !== "object" ||
    group === null ||
    !("hooks" in group) ||
    !Array.isArray(group.hooks)
  ) {
    return group
  }
  const all: unknown[] = group.hooks.map((h: unknown) => h)
  const left = all.filter((h) => !ours(h))
  if (left.length === all.length) {
    return group
  }
  return left.length === 0 ? null : { ...group, hooks: left }
}

/** Puts the standalone hook in the user's Claude Code settings in `home`, if it isn't there. */
export const installStandalone = (dir: string, home = os.homedir()) => {
  const file = path.join(home, ".claude", "settings.json")
  const there = existsSync(file) ? lstatSync(file) : null
  // A link (to a dotfiles repository) is theirs to change: written over, it would stop being one.
  if (there?.isSymbolicLink() === true) {
    return false
  }
  const text = textOf(file)
  if (text === null && there !== null) {
    return false
  }
  const next = withStandalone(text, dir)
  if (next !== null) {
    mkdirSync(path.dirname(file), { recursive: true })
    // As private as it was: Claude Code keeps it 0600.
    writeFileAtomic(file, next, { mode: there === null ? 0o600 : there.mode % 0o1000 })
  }
  return next !== null
}

/**
 * Why the heavy work a command runs is refused, by the hook's mode, or null: over ssh on one of
 * the user's laptops (`--laptops=`) from any machine, and by the mode, cargo builds or all of it.
 */
const heavyRefusal = (command: string, args: readonly string[], cwd: { cwd?: string }) => {
  const marked = (process.env.SWITCH_WORK ?? "") !== ""
  const machines = args.find((a) => !a.startsWith("--")) ?? ""
  const elsewhere = machines.split(",").filter((m) => m !== "")
  const laptops = (args.find((a) => a.startsWith("--laptops="))?.slice("--laptops=".length) ?? "")
    .split(",")
    .filter((m) => m !== "")
  const services = (
    args.find((a) => a.startsWith("--services="))?.slice("--services=".length) ?? ""
  )
    .split(",")
    .filter((m) => m !== "")
  // On Dec 10 a task on another machine built the desktop app over ssh on the user's laptop.
  const unsafe = marked ? (maintenance(command) ?? serviceRefusal(command, services)) : null
  if (unsafe !== null) {
    return unsafe
  }
  const remote = marked ? sshHeavy(command, laptops, cwd) : null
  if (remote !== null) {
    return sshRefusal(`run ${remote}`, elsewhere)
  }
  const mode = args.find((a) => a === "--no-builds" || a === "--wipes") ?? machines
  if (mode === "--no-builds") {
    const built = marked ? cargoBuild(command, cwd) : null
    return built === null ? null : buildRefusal(`run ${built}`)
  }
  if (mode === "--wipes") {
    return null
  }
  const found = heavy(command, cwd)
  return found === null ? null : refusal(`run ${found}`, elsewhere)
}

const decodeShell = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ tool_input: Schema.Record(Schema.String, Schema.Unknown) }),
  ),
)

/**
 * In a space's conversation (its work, `space:…`), a shell command runs for at most the budget
 * (budget.ts), as an extension's call does there (pace.ts): past it, Claude Code moves it to the
 * background, and the turn is free for the user. One already in the background runs as it is.
 */
export const shellPaced = (input: Record<string, unknown>, work: string) => {
  if (!work.startsWith("space:") || input.run_in_background === true) {
    return null
  }
  const given = typeof input.timeout === "number" ? input.timeout : Infinity
  return given <= BUDGET_MS ? null : { ...input, timeout: BUDGET_MS }
}

const paced = (raw: string, work: string) => {
  const given = decodeShell(raw)
  const input = Option.isSome(given) ? shellPaced(given.value.tool_input, work) : null
  if (input === null) {
    return
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: input,
      },
    }),
  )
}

/** The answer to a PermissionRequest (permit.ts): refused with why, or allowed. */
const permit = (
  command: string,
  asked: { readonly cwd?: string; readonly transcript_path?: string },
) => {
  const home = os.homedir()
  const why = permitRefusal(command, {
    work: process.env.SWITCH_WORK ?? "",
    cwd: asked.cwd ?? home,
    home,
    began: beganAt(asked.transcript_path),
  })
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: why === null ? { behavior: "allow" } : { behavior: "deny", message: why },
      },
    }),
  )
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
