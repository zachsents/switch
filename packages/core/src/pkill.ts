// macOS's pkill (BSD) reads options only before its pattern: every word after the first pattern is
// another pattern, options included. On Dec 11 a task on the Mac mini ran
// `pkill -f "cat" -U $USER -x`, which with -f matched the user name and "-x" anywhere in every process's
// command line: it SIGTERMed every extension there and every Claude session but its own ancestors,
// a triage completion among them, and the user's apps. The guard refuses a pkill or pgrep with an
// option after its pattern, saying the same command with its options first (which reads the same
// on Linux), and a pkill -f whose pattern matches the user's own name or home folder.
import os from "node:os"

// Where a command starts: the line's start, after a separator, a quote (ssh's or `sh -c`'s words),
// or a wrapper that runs the rest.
const AT =
  /(?<at>^|[;&|(\n\u0060'"]|\$\()\s*(?:(?:sudo|nohup|exec|command|time|env(?:\s+\w+=\S*)*)\s+)*(?:\S*\/)?(?<program>pkill|pgrep)(?=\s)/gmu

// Options that take the next word as their argument: BSD's and procps' short ones, procps' long.
const SHORT_ARG = new Set(["F", "G", "g", "P", "s", "t", "U", "u", "c", "L"])
const LONG_ARG = new Set([
  "--signal",
  "--euid",
  "--uid",
  "--group",
  "--pgroup",
  "--parent",
  "--session",
  "--terminal",
  "--pidfile",
  "--ns",
  "--nslist",
  "--runstates",
  "--cgroup",
])

// What runs a quoted command line's words.
const RUNS = /(?:^|[\s;&|(])(?:ssh|sh|bash|zsh|dash|eval|xargs|watch|timeout)(?=\s)/u

/**
 * The command's own text before `at`: from its line's last separator outside quotes, so an `ssh`
 * earlier on the line (`ssh a 'x'; printf '%s' '… pkill …'`) isn't what runs this quote's words.
 */
const commandBefore = (text: string, at: number) => {
  const line = text.slice(text.lastIndexOf("\n", at - 1) + 1, at)
  let start = 0
  let quote = ""
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i] ?? ""
    if (quote !== "") {
      quote = c === quote ? "" : quote
    } else if (c === "'" || c === '"') {
      quote = c
    } else if (";&|".includes(c)) {
      start = i + 1
    }
  }
  return line.slice(start)
}

// A heredoc's lines, unless a shell (sh, bash, zsh, ssh) runs them: what `cat` writes to a file or
// `python` reads is data, not a command (guard.ts's sleepLoop reads them the same).
const HEREDOC =
  /^(?<head>[^\n]*?)<<-?\s*(?<q>['"]?)(?<tag>\w+)\k<q>[^\n]*\n[\s\S]*?\n\s*\k<tag>\s*(?=\n|$)/gmu
const SHELL = /(?:^|[\s|;&(/])(?:sh|bash|zsh|ssh)(?=\s|$)/u

/** `command` with the heredocs no shell runs left out, their heads kept. */
const ownLines = (command: string) =>
  command.replaceAll(HEREDOC, (all: string, head: string) => (SHELL.test(head) ? all : head))

/** The words of one command from `from`, quotes taken off, up to where it ends. */
const wordsFrom = (text: string, from: number) => {
  const words: string[] = []
  let i = from
  for (;;) {
    while (i < text.length && (text[i] === " " || text[i] === "\t")) {
      i += 1
    }
    const c = text[i]
    if (c === undefined || ";&|)\n<>`".includes(c) || /^\d?>/u.test(text.slice(i, i + 2))) {
      return words
    }
    let word = ""
    while (i < text.length && !" \t;&|)\n<>`".includes(text[i] ?? "")) {
      const ch = text[i] ?? ""
      if (ch === "'" || ch === '"') {
        const close = text.indexOf(ch, i + 1)
        // An unmatched quote closes the words around the command (ssh's), not one of its own.
        if (close === -1) {
          return word === "" ? words : [...words, word]
        }
        word += text.slice(i + 1, close)
        i = close + 1
      } else {
        word += ch
        i += 1
      }
    }
    words.push(word)
  }
}

const takesArg = (w: string) =>
  w.startsWith("--") ? LONG_ARG.has(w) : SHORT_ARG.has(w.at(-1) ?? "") && /^-[A-Za-z]+$/u.test(w)

export interface Found {
  readonly program: string
  readonly options: readonly string[]
  readonly patterns: readonly string[]
  /** The words macOS reads as patterns too: options after the first pattern. */
  readonly late: readonly string[]
  /** A -f pattern matching the user's own name or home folder: every process run from it. */
  readonly broad: string | null
}

/** Whether `pattern`, as pkill takes it (an extended regex), matches `text`. */
const matches = (pattern: string, text: string) => {
  try {
    return new RegExp(pattern, "u").test(text)
  } catch {
    return text.includes(pattern)
  }
}

/** One command's words split as pkill reads them: options (with their arguments) and patterns. */
const split = (words: readonly string[]) => {
  const options: string[] = []
  const patterns: string[] = []
  const late: string[] = []
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i] ?? ""
    if (w.startsWith("-") && w !== "-" && w !== "--") {
      const first = options.length
      options.push(w)
      if (takesArg(w) && i + 1 < words.length) {
        i += 1
        options.push(words[i] ?? "")
      }
      if (patterns.length > 0) {
        late.push(...options.slice(first))
      }
    } else if (w !== "--") {
      patterns.push(w)
    }
  }
  return { options, patterns, late }
}

/** Who runs the command: a -f pattern matching their name or home folder matches all they run. */
export interface Me {
  readonly user: string
  readonly home: string
}

const thisUser = (): Me => ({ user: os.userInfo().username, home: os.homedir() })

/** A -f pattern of a pkill's matching the user's name or home folder, or null. */
const broadOf = (program: string, words: ReturnType<typeof split>, me: Me) => {
  // pkill -f takes every word from the first pattern on as patterns, on macOS.
  const full = words.options.some((o) => /^-[A-Za-z]*f/u.test(o) && !o.startsWith("--"))
  if (program !== "pkill" || !full) {
    return null
  }
  const patterns = [...words.patterns, ...words.late.filter((w) => !w.startsWith("-"))]
  const mine = [me.user, me.home].filter((t) => t !== "")
  return patterns.find((p) => p !== "" && mine.some((t) => matches(p, t))) ?? null
}

/**
 * A pkill or pgrep in `command` with an option after its pattern, or a pkill -f matching the
 * user's name or home folder: its words as pkill reads them, or null. `pkill -f cat -U $USER -x`
 * gives options ["-f", "-U", "$USER", "-x"], patterns ["cat"], and late (the words macOS reads as
 * patterns too) ["-U", "$USER", "-x"].
 */
export const pkillMisordered = (command: string, me: Me = thisUser()): Found | null => {
  const own = ownLines(command)
  for (const m of own.matchAll(AT)) {
    const at = m.groups?.at ?? ""
    // A quote starts a command only for what runs its words (ssh, `sh -c`, eval): `grep "pkill …"`
    // names one.
    if ((at === "'" || at === '"') && !RUNS.test(commandBefore(own, m.index))) {
      continue
    }
    const words = split(wordsFrom(own, m.index + m[0].length))
    const program = m.groups?.program ?? "pkill"
    const broad = broadOf(program, words, me)
    if (words.late.length > 0 || broad !== null) {
      return { program, ...words, broad }
    }
  }
  return null
}

const shellWord = (w: string) =>
  /^[\w@%+=:,./-]+$/u.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`

/** Why the guard refuses it, with the command as it should read. */
export const pkillRefusal = (found: Found) => {
  const run = [found.program, ...found.options, ...found.patterns].map(shellWord).join(" ")
  const dec11 =
    '(on Dec 11, `pkill -f "cat" -U $USER -x` SIGTERMed every extension, Claude session and app of the user\'s on a Mac)'
  if (found.late.length > 0) {
    return `Refused: macOS's ${found.program} reads options only before its pattern, so here ${found.late
      .map(shellWord)
      .join(
        " ",
      )} would be patterns too, and with -f they match every process whose command line holds them ${dec11}. Put the options first: \`${run}\`.`
  }
  return `Refused: with -f, the pattern ${shellWord(found.broad ?? "")} matches the user's own name or home folder, so it matches every process run from there ${dec11}. Name what to stop by something only it has: its script's full path, a port, or a pid.`
}
