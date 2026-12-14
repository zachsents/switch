// Over ssh on a machine that only serves (its config provides `service-only`: the core's), an
// agent runs reads and light commands only: no stop or restart, backup, restore, copy in or out,
// build, test, interpreter or shell fed a script. Heavy work there slowed every send (Dec 13), and
// it goes to a worker instead. A machine is known by its name and the other names ssh reaches it
// by (`aliases` in its config: a tailnet address, a domain). The hook reads a turn's command line;
// the ssh stand-in (guard.ts), a script's ssh as it was called, with SWITCH_SERVICES naming them.
// Only the off-machine backup's pull (scripts/backup-pull.sh) passes from a script, and only its
// own two commands, as they are: the read of the backups and the timestamp of a pull. On Dec 13
// the first guard refused the timestamp, and the backup check would have failed in two days.
import { hostOf } from "switch-ext-kit/laptop"

/** What a machine provides that keeps the core alone, as the services the guard keeps light. */
export const SERVICE_ONLY = "service-only"

/** What a machine's `aliases` become among what it provides: `ssh:<another name ssh reaches it by>`. */
export const ALIAS = "ssh:"

/** The names ssh reaches a machine by: its own and its aliases. */
export const sshNames = (m: { readonly id: string; readonly provides: readonly string[] }) => [
  m.id,
  ...m.provides.filter((p) => p.startsWith(ALIAS)).map((p) => p.slice(ALIAS.length)),
]

/** The names of the machines that only serve, among `machines`. */
export const servicesOf = (
  machines: readonly { readonly id: string; readonly provides: readonly string[] }[],
) => [...new Set(machines.filter((m) => m.provides.includes(SERVICE_ONLY)).flatMap(sshNames))]

export const SERVICE_REFUSAL =
  "Live services only over ssh there. Use a worker for builds, checks and restores. Only the deploy lane may stop the core."

const REACHES = /\b(?:ssh|scp|rsync|sftp)\b/iu
const HEAVY = new RegExp(
  [
    String.raw`\b(?:stop|restart|kill|pkill|killall|disable|mask|isolate|try-restart|reboot|shutdown|systemd-run|backup|restore\w*|reindex|vacuum|zstd\w*|gunzip|unzip|rsync|scp|bun|cargo|npm|make|tsc|oxlint|dd|tar|gzip|python\w*|node|benchmark|fio)\b`,
    String.raw`\bsqlite3\b(?!\s+-readonly\b)`,
    String.raw`\.(?:backup|dump|import|load|shell|read)\b`,
    String.raw`\b(?:create|drop)\s+(?:unique\s+)?index\b`,
    String.raw`\b(?:sh|bash|zsh)\s*(?:-s|<<|$)`,
    String.raw`\b(?:backup|ship|deploy)\.sh\b`,
  ].join("|"),
  "iu",
)

const named = (services: readonly string[]) => new Set(services.map(hostOf))

/**
 * Why a turn's shell command is refused: it reaches one of `services` (by any of its names) over
 * ssh, scp, rsync or sftp and runs what isn't light there. Null when it doesn't.
 */
export const serviceRefusal = (command: string, services: readonly string[]): string | null => {
  if (services.length === 0 || !REACHES.test(command)) {
    return null
  }
  const names = named(services)
  const reached = command
    .split(/[\s'"`;&|()<>,]+/u)
    .some((word) => word !== "" && names.has(hostOf(word)))
  return reached && HEAVY.test(command) ? SERVICE_REFUSAL : null
}

/** ssh's options that take a value (`-p 22`, `-o X`). */
const VALUED = new Set("BbcDEeFIiJLlmOoPpQRSWw")

/** Where an ssh call goes and what it runs there, from its arguments. */
const destination = (args: readonly string[]) => {
  let at = 0
  while (at < args.length) {
    const arg = args[at] ?? ""
    if (arg === "--") {
      at += 1
      break
    }
    if (!arg.startsWith("-")) {
      break
    }
    at += arg.length === 2 && VALUED.has(arg[1] ?? "") ? 2 : 1
  }
  return { host: args[at] ?? "", remote: args.slice(at + 1).join(" ") }
}

// The pull's own two commands, as scripts/backup-pull.sh gives them: the timestamp of a pull, and
// rsync's read of the backups, through the backup's lock or not. Never one that removes what it read.
const RECEIPT = /^date \+%s > ~\/\.switch\/backup-pulled$/u
const PULL =
  /^(?:flock -w \d+ \S*\/\.switch\/backup\.lock )?rsync --server --sender(?: -[\w.]+| --(?!remove)[\w-]+(?:=[\w.-]+)?)* \. [\w./~-]+$/u

/** Whether an ssh call is the backup pull's own: its read of the backups or its timestamp. */
export const pullsBackup = (args: readonly string[]) => {
  const { remote } = destination(args)
  return RECEIPT.test(remote) || PULL.test(remote)
}

/**
 * Why a script's ssh call, by its arguments, is refused: it reaches one of `services` and runs what
 * isn't light there, but for the backup pull's own commands. Null when it doesn't.
 */
export const sshRefusal = (args: readonly string[], services: readonly string[]): string | null => {
  const { host, remote } = destination(args)
  if (host === "" || !named(services).has(hostOf(host)) || pullsBackup(args)) {
    return null
  }
  return HEAVY.test(remote) ? SERVICE_REFUSAL : null
}
