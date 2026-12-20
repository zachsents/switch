// Over ssh on a machine that only serves (its config provides `service-only`: the core's), an
// agent runs reads and light commands only. Heavy work there (builds, restores, copies, stops) is
// found by the kit's reading of what runs there (sshHeavy, by executable); here, what it can't
// see: a shell fed a script on its input, and a write of the backup's pull timestamp, which would
// make a missing backup look fresh. A machine is known by its name and the other names ssh reaches
// it by (`aliases` in its config: a tailnet address, a domain). The hook reads a turn's command
// line; the ssh stand-in (guard.ts), a script's ssh call as it was made. Only the off-machine
// backup's pull, run by the host script of that name (BACKUP_PULL), passes with its own
// commands, as scripts/backup-pull.sh makes them: the repository's view asked for and dropped,
// rsync's read of the backups, and the timestamp.
// On Dec 13 a guard made by hand outside the repository refused the timestamp, two hourly pulls
// failed, and in two days the backup check would have failed too.
import { asked, hostOf, sshCall, sshCalls, sshHeavy, sshRefusal } from "switch-ext-kit/laptop"

/** What a machine provides that keeps the core alone, as the services the guard keeps light. */
export const SERVICE_ONLY = "service-only"

/** What a machine's `aliases` become among what it provides: `ssh:<another name ssh reaches it by>`. */
export const ALIAS = "ssh:"

/** The host script that runs the off-machine backup's pull (scripts/backup-pull.sh), by its name. */
export const BACKUP_PULL = "backup-pull"

interface MachineLike {
  readonly id: string
  readonly provides: readonly string[]
}

/** The names ssh reaches a machine by: its own and its aliases. */
export const sshNames = (m: MachineLike) => [
  m.id,
  ...m.provides.filter((p) => p.startsWith(ALIAS)).map((p) => p.slice(ALIAS.length)),
]

/** The names of the machines that only serve, among `machines`. */
export const servicesOf = (machines: readonly MachineLike[]) => [
  ...new Set(machines.filter((m) => m.provides.includes(SERVICE_ONLY)).flatMap(sshNames)),
]

/** The names of the machines an agent's heavy work over ssh is kept off: the laptops and services. */
export const keptOf = (machines: readonly MachineLike[]) => [
  ...new Set(
    machines
      .filter((m) => m.provides.includes("personal") || m.provides.includes(SERVICE_ONLY))
      .flatMap(sshNames),
  ),
]

export const STDIN_REFUSAL =
  "Refused: a shell over ssh on a machine that only serves, fed its script on its input, can't be read for what it runs. Give the command itself to ssh, or run the work on a worker."
export const RECEIPT_REFUSAL =
  "Refused: only the off-machine backup's pull records that it pulled; written by anything else, a missing backup would look fresh."

const SHELL = /^(?:\S*\/)?(?:sh|bash|zsh|dash)$/u
// A here document on the line is read by sshHeavy; a script fed any other way isn't.
const HEREDOC = /<<-?\s*['"]?[A-Za-z_]/u
const RECEIPT = /\.switch\/backup-pulled\b/u
const READS = /^(?:cat|stat|ls|head|tail|wc|test)$/u

/** Why one ssh call's remote command, on a machine that only serves, is refused past sshHeavy. */
const beyondHeavy = (command: string, fed: boolean) => {
  const words = command.split(/\s+/u).filter((w) => w !== "")
  if (
    !fed &&
    (words.length === 0 ||
      (SHELL.test(words[0] ?? "") && words.slice(1).every((w) => w.startsWith("-"))))
  ) {
    return STDIN_REFUSAL
  }
  if (RECEIPT.test(command) && !(READS.test(words[0] ?? "") && !/[>|;&`$]/u.test(command))) {
    return RECEIPT_REFUSAL
  }
  return null
}

/**
 * Why a turn's shell command is refused for what sshHeavy can't see on a machine that only serves
 * (by any of `services`' names): a shell fed its script some way but a here document, or a write of
 * the pull's timestamp. Null when it doesn't; sshHeavy reads the rest.
 */
export const serviceRefusal = (command: string, services: readonly string[]): string | null => {
  if (services.length === 0) {
    return null
  }
  const names = new Set(services.map(hostOf))
  const fed = HEREDOC.test(command)
  for (const call of sshCalls(command)) {
    const why = names.has(call.host) ? beyondHeavy(call.command, fed) : null
    if (why !== null) {
      return why
    }
  }
  return null
}

// The pull's own commands, word by word as rsync and scripts/backup-pull.sh give ssh them: the
// timestamp, and openrsync's read of one of the backups (switch.restic, switch.sparsebundle), through
// the backup's lock or not. A path is absolute, of plain names, never `..`.
const LOCK = /^(?:~|\/(?:home|Users)\/[\w.-]+)\/\.switch\/backup\.lock$/u
const ROOT = /^(?:\/[\w.-]+)+\/switch\.(?:restic|sparsebundle)\/$/u
const READ = ["rsync", "--server", "--sender", "--delete-before", "-r", "-t", "--dirs", "."]

// The repository's view the pull reads (scripts/backup.sh view): asked for, then dropped by its path.
const VIEW = "sh ~/.switch/current/backup.sh view"
const UNVIEW = /^sh ~\/\.switch\/current\/backup\.sh unview (?:\/[\w.-]+)+\/\.pull-\d+-\d+$/u

const pullShape = (command: string) => {
  if (command === "date +%s > ~/.switch/backup-pulled" || command === VIEW) {
    return true
  }
  if (UNVIEW.test(command)) {
    return !command.split("/").includes("..")
  }
  const words = command.split(" ")
  const lock = words[0] === "flock" && words[1] === "-w" && /^\d{1,5}$/u.test(words[2] ?? "")
  if (lock && !LOCK.test(words[3] ?? "")) {
    return false
  }
  const locked = lock ? words.slice(4) : words
  if (locked.length !== READ.length + 1) {
    return false
  }
  const root = locked.at(-1) ?? ""
  return READ.every((w, i) => locked[i] === w) && ROOT.test(root) && !root.split("/").includes("..")
}

/** Whether a script's ssh call is the backup pull's own: run by its host script, in its shape. */
export const pullsBackup = (
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => {
  const call = sshCall(["ssh", ...args])
  return (
    env.SWITCH_SCRIPT === BACKUP_PULL &&
    (env.SWITCH_RUN ?? "") !== "" &&
    call !== null &&
    pullShape(call.command)
  )
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

/**
 * Why a script's ssh call, by its arguments, is refused on a machine that only serves (by any of
 * `services`' names): heavy work there as sshHeavy finds it, a shell fed its script, or a write of
 * the pull's timestamp; but the backup pull's own commands. Null when it isn't. The user's asking
 * comes in `env` (`PERSON_ASKED='…' ssh …` sets it there, never in the arguments): with it, heavy
 * work passes, as the hook passes a command led by it; a fed shell and the timestamp still don't.
 * On Dec 19 the stand-in refused a write the user had asked for, twice, though its refusal said to
 * lead the command with PERSON_ASKED, and the task went around it to the real ssh.
 */
export const sshArgvRefusal = (
  args: readonly string[],
  services: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null => {
  const call = sshCall(["ssh", ...args])
  if (call === null || !services.map(hostOf).includes(call.host) || pullsBackup(args, env)) {
    return null
  }
  const heavy = asked(env.PERSON_ASKED)
    ? null
    : sshHeavy(["ssh", ...args].map(quote).join(" "), services)
  return heavy === null ? beyondHeavy(call.command, false) : sshRefusal(`run ${heavy}`)
}
