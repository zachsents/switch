// An agent never kills by name: a name or a pattern matches others' processes as well as its own. On
// Dec 21 a task's `pkill -x cat`, for one it had started, ended every `cat` on a Mac, those its host
// reads the extensions through among them; on Dec 11 one with -f had ended every extension, Claude
// session and app there. So a pkill or killall is refused, and a kill given what pgrep, pidof or ps
// lists in the same command, whatever they'd match: a pid is recorded when its process starts, or
// read off a list first. What one process started, by its exact pid alone (`pkill -P <pid>`), isn't
// by name. One reading of a command for it, shared by the core's hook on a turn's Bash command, the
// macOS extension's exec, the hosts extension's run and a script as it's set (scripts-app.ts); a
// script a command runs is read as the sleep rule's are (poll.ts).
import { foreign, inLines } from "./poll.ts"
import {
  assignment,
  commandsOf,
  dashC,
  isOption,
  LEADING,
  nameOf,
  SHELLS,
  sshCall,
} from "./shell.ts"
import type { SimpleCommand } from "./shell.ts"

const BY_NAME = new Set(["pkill", "killall"])
const LISTS = new Set(["pgrep", "pidof", "ps"])
/** What closes a loop or a group: it prints what the commands in it did. */
const CLOSES = new Set(["done", "fi", "esac", "}"])
/** Options of what leads a command that take the next word (`sudo -u root`, `xargs -I {}`). */
const VALUED = /^-[IJadgsu]$/u
/** What `timeout` and `nice -n` are given. */
const AMOUNT = /^[\d.]+[smhd]?$/u
/** A signal, as pkill is given one (`-9`, `-TERM`). */
const SIGNAL = /^-(?:\d+|[A-Z]{2}[A-Z\d]*)$/u
const DEPTH = 3

/** Where a command's own program stands in its words. */
const programAt = (words: readonly string[]) => {
  let at = 0
  while (at < words.length) {
    const word = words[at] ?? ""
    // `command -v pkill` only asks where it is.
    const asks = word === "command" && /^-[vV]$/u.test(words[at + 1] ?? "")
    const leads = LEADING.has(nameOf(word)) || assignment(word) !== null || isOption(word)
    if (asks || !(leads || AMOUNT.test(word))) {
      break
    }
    at += VALUED.test(word) ? 2 : 1
  }
  return at
}

/**
 * Whether a pkill or pgrep is given a parent's pid and nothing else but a signal (`-P <pid>`): what
 * that process started, with no name to match others' by. What launchd or init (1) did is everyone's.
 */
const byParent = (name: string, args: readonly string[]) => {
  const asked = args.filter((a) => !SIGNAL.test(a)).join(" ")
  const pids = /^-P ?(?<pids>\S*)$/u.exec(asked)?.groups?.pids
  return /^p(?:kill|grep)$/u.test(name) && pids !== undefined && !pids.split(",").includes("1")
}

/** The text a command has a shell run: `sh -c`'s, `eval`'s and `trap`'s words, or `ssh`'s. */
const handed = (words: readonly string[]) => {
  const [program = "", ...rest] = words
  const name = nameOf(program)
  if (name === "eval") {
    return rest.join(" ")
  }
  // The signals it's trapped on, after it, aren't its words.
  if (name === "trap") {
    return rest.find((w) => w !== "--") ?? null
  }
  return SHELLS.has(name) ? dashC(rest) : (sshCall(words)?.command ?? null)
}

/** The variables a command sets: `for`'s, `read`'s, or its assignments. */
const sets = (words: readonly string[], at: number) => {
  const rest = words.slice(at + 1)
  if (words[at] === "for") {
    return rest.slice(0, 1)
  }
  return words[at] === "read" ? rest : words.flatMap((w) => assignment(w)?.[0] ?? [])
}

interface Scope {
  /** The variables that hold what a listing printed; "" for a bare `$`, a substitution's output. */
  readonly listed: Set<string>
  /** Whether all of it reads what a listing printed (`pgrep x | sh -c '…'`). */
  readonly fed: boolean
  readonly depth: number
}

/** What kills by name in some commands, and whether they print a listing. */
interface Found {
  readonly kill?: string
  readonly lists: boolean
}

const holds = (words: readonly string[], listed: ReadonlySet<string>) =>
  words.some((w) =>
    [...w.matchAll(/\$\{?(?<name>\w*)/gu)].some((m) => listed.has(m.groups?.name ?? "")),
  )

/** One command, `fed` when it reads what a listing printed. */
const one = ({ words, inner }: SimpleCommand, s: Scope, fed: boolean): Found => {
  const at = programAt(words)
  const name = nameOf(words[at] ?? "")
  const children = byParent(name, words.slice(at + 1))
  if (BY_NAME.has(name) && !children) {
    return { kill: `a \`${name}\` by name`, lists: false }
  }
  const within = walk(inner, s)
  const text = s.depth < DEPTH ? handed(words.slice(at)) : null
  const run = walk(text === null ? [] : commandsOf(text), {
    listed: new Set(within.lists ? [...s.listed, ""] : s.listed),
    fed,
    depth: s.depth + 1,
  })
  if (within.kill !== undefined || run.kill !== undefined) {
    return within.kill === undefined ? run : within
  }
  const given = fed || within.lists || holds(words, s.listed)
  // `kill -0` only asks whether it's there.
  if ((name === "kill" || BY_NAME.has(name)) && given && words[at + 1] !== "-0") {
    return { kill: `a \`${name}\` given what \`pgrep\` or \`ps\` lists`, lists: false }
  }
  for (const v of sets(words, at)) {
    if (given) {
      s.listed.add(v)
    } else {
      s.listed.delete(v)
    }
  }
  return { lists: given || run.lists || (LISTS.has(name) && !children) }
}

const walk = (commands: readonly SimpleCommand[], s: Scope): Found => {
  let lists = false
  let before = false
  for (const c of commands) {
    const found = one(c, s, s.fed || (c.piped && before))
    if (found.kill !== undefined) {
      return found
    }
    before = CLOSES.has(c.words[0] ?? "") ? before : found.lists
    lists ||= before
  }
  return { lists }
}

/**
 * What in a shell command kills by name, as a refusal's subject, or null: a pkill or killall, or a
 * kill given what pgrep, pidof or ps lists in the same command (by a pipe, a substitution or a
 * variable), read into `sh -c`, ssh, and the scripts it runs that git doesn't track (`read` gives
 * one's text: null for a script that isn't on this machine).
 */
export const killsByName = (
  command: string,
  cwd?: string,
  read?: (file: string) => string | null,
): string | null =>
  inLines(
    command,
    (text) => walk(commandsOf(text), { listed: new Set(), fed: false, depth: 0 }).kill ?? null,
    cwd,
    read,
  )

/** `killsByName` for the text of a script of its own: one of another language has none. */
export const scriptKillsByName = (
  text: string,
  read?: (file: string) => string | null,
): string | null => (foreign(text) ? null : killsByName(text, "/", read))

/** Why a kill by name (`found`, as `killsByName` gives it) is refused, and what to do instead. */
export const killRefusal = (found: string): string =>
  `Refused: ${found}: it stops whatever matches, not only what's yours. Kill by exact pid: record it when you start something (\`cmd & echo $! > cmd.pid\`), or list the matches in a command of their own first (\`pgrep -fl cmd\`), then \`kill\` the pids that are yours. \`pkill -P <pid>\`, with no name, stops what one of yours started.`
