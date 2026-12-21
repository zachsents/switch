// A shell command line's simple commands, ported from Switchboard's `sb guard`: enough of sh to say
// what a line runs, never to run it.

/** One simple command of a line. */
export interface SimpleCommand {
  /** Its words, quotes taken off; what a substitution prints stands as `$`. */
  readonly words: string[]
  /** The commands in its words' substitutions. */
  readonly inner: SimpleCommand[]
  /** Whether it reads what the command before it prints (`a | b`). */
  readonly piped: boolean
}

interface Lexer {
  readonly line: string
  i: number
  word: string
  inWord: boolean
  words: string[]
  inner: SimpleCommand[]
  piped: boolean
  readonly commands: SimpleCommand[]
  heredocs: { readonly delimiter: string; readonly tabs: boolean }[]
}

const at = (l: Lexer, offset = 0) => l.line.charAt(l.i + offset)

const until = (s: string, from: number, c: string) => {
  const found = s.indexOf(c, from)
  return found === -1 ? s.length : found
}

/** Where the bracket opened before `from` closes, past nested ones and quotes. */
const closing = (s: string, from: number) => {
  let depth = 1
  let quote = ""
  for (let i = from; i < s.length; i += 1) {
    const c = s.charAt(i)
    if (quote !== "") {
      quote = c === quote ? "" : quote
    } else if (c === "'" || c === '"') {
      quote = c
    } else if (c === "\\") {
      i += 1
    } else if (c === "(" || c === ")") {
      depth += c === "(" ? 1 : -1
      if (depth === 0) {
        return i
      }
    }
  }
  return s.length
}

const endWord = (l: Lexer) => {
  if (l.inWord) {
    l.words.push(l.word)
    l.word = ""
    l.inWord = false
  }
}

const endCommand = (l: Lexer) => {
  if (l.words.length > 0) {
    l.commands.push({ words: l.words, inner: l.inner, piped: l.piped })
    l.words = []
    l.inner = []
    l.piped = false
  }
}

/** `$(…)` or a backquote from `open`: its commands go first; what it prints stands as `$`. */
const substitution = (l: Lexer, open: number, backquote: boolean) => {
  const close = backquote ? until(l.line, open, "`") : closing(l.line, open)
  l.inner.push(...commandsOf(l.line.slice(open, close)))
  l.word += "$"
  l.inWord = true
  l.i = close + 1
}

const doubleQuoted = (l: Lexer) => {
  l.i += 1
  l.inWord = true
  while (l.i < l.line.length && at(l) !== '"') {
    const d = at(l)
    if (d === "\\" && '"\\$`'.includes(at(l, 1)) && l.i + 1 < l.line.length) {
      l.word += at(l, 1)
      l.i += 2
    } else if (d === "$" && at(l, 1) === "(") {
      substitution(l, l.i + 2, false)
    } else if (d === "`") {
      substitution(l, l.i + 1, true)
    } else {
      l.word += d
      l.i += 1
    }
  }
  l.i += 1
}

const newline = (l: Lexer) => {
  endWord(l)
  endCommand(l)
  l.i += 1
  // Here documents' bodies, line by line to each delimiter.
  for (const h of l.heredocs) {
    while (l.i < l.line.length) {
      const eol = until(l.line, l.i, "\n")
      const body = l.line.slice(l.i, eol)
      l.i = eol + 1
      if ((h.tabs ? body.replace(/^\t+/u, "") : body) === h.delimiter) {
        break
      }
    }
  }
  l.heredocs = []
}

const operator = (l: Lexer) => {
  endWord(l)
  // `2>&1` and `&>` are redirections, not a list's `&`.
  if (at(l) === "&" && (at(l, 1) === ">" || at(l, -1) === ">")) {
    l.i += 1
    return
  }
  endCommand(l)
  // `a | b` and `a |& b`: b reads a. `a || b` doesn't.
  if (at(l) === "|") {
    l.piped = at(l, 1) !== "|"
    l.i += at(l, 1) === "|" || at(l, 1) === "&" ? 2 : 1
    return
  }
  l.i += 1
}

const BREAKS = ";&|<>()"

const hereDocument = (l: Lexer) => {
  let j = l.i + 2
  const tabs = l.line.charAt(j) === "-"
  j += tabs ? 1 : 0
  while (l.line.charAt(j) === " " || l.line.charAt(j) === "\t") {
    j += 1
  }
  let delimiter = ""
  while (j < l.line.length && !/\s/u.test(l.line.charAt(j)) && !BREAKS.includes(l.line.charAt(j))) {
    const d = l.line.charAt(j)
    delimiter += d === "'" || d === '"' || d === "\\" ? "" : d
    j += 1
  }
  l.heredocs.push({ delimiter, tabs })
  l.i = j
}

/** The word a redirection sends to: skipped, quotes and all. */
const target = (l: Lexer) => {
  while (at(l) === " " || at(l) === "\t") {
    l.i += 1
  }
  let quote = ""
  while (l.i < l.line.length) {
    const t = at(l)
    if (quote !== "") {
      quote = t === quote ? "" : quote
    } else if (t === "'" || t === '"') {
      quote = t
    } else if (/\s/u.test(t) || BREAKS.includes(t)) {
      return
    }
    l.i += 1
  }
}

const redirection = (l: Lexer) => {
  // A file descriptor's number just before it isn't a word (`2>`).
  if (l.inWord && /^\d+$/u.test(l.word)) {
    l.word = ""
    l.inWord = false
  }
  endWord(l)
  if (at(l) === "<" && at(l, 1) === "<" && at(l, 2) !== "<") {
    hereDocument(l)
    return
  }
  l.i += 1
  while (l.i < l.line.length && "<>|".includes(at(l))) {
    l.i += 1
  }
  if (at(l) === "&") {
    l.i += 1
    while (l.i < l.line.length && /[\d-]/u.test(at(l))) {
      l.i += 1
    }
    return
  }
  target(l)
}

const plain = (l: Lexer, c: string) => {
  l.word += c
  l.inWord = true
  l.i += 1
}

const step = (l: Lexer) => {
  const c = at(l)
  if (c === "\\") {
    const next = at(l, 1)
    if (next !== "" && next !== "\n") {
      plain(l, next)
      l.i += 1
      return
    }
    l.i += 2
  } else if (c === "'") {
    const close = until(l.line, l.i + 1, "'")
    l.word += l.line.slice(l.i + 1, close)
    l.inWord = true
    l.i = close + 1
  } else if (c === '"') {
    doubleQuoted(l)
  } else if (c === "$" && at(l, 1) === "(") {
    substitution(l, l.i + 2, false)
  } else if (c === "`") {
    substitution(l, l.i + 1, true)
  } else if (c === "#" && !l.inWord) {
    l.i = until(l.line, l.i, "\n")
  } else if (c === " " || c === "\t") {
    endWord(l)
    l.i += 1
  } else if (c === "\n") {
    newline(l)
  } else if (";&|()".includes(c)) {
    operator(l)
  } else if (c === "<" || c === ">") {
    redirection(l)
  } else {
    plain(l, c)
  }
}

/**
 * A command line's simple commands, in the order they'd run: split at `;`, `&`, `|`, newlines and
 * parentheses, each with those in its `$(…)` and backquotes. Redirections, comments and here
 * documents' bodies aren't words.
 */
export const commandsOf = (line: string): SimpleCommand[] => {
  const l: Lexer = {
    line,
    i: 0,
    word: "",
    inWord: false,
    words: [],
    inner: [],
    piped: false,
    commands: [],
    heredocs: [],
  }
  while (l.i < line.length) {
    step(l)
  }
  endWord(l)
  endCommand(l)
  return l.commands
}

const flat = (c: SimpleCommand): string[][] => [...c.inner.flatMap(flat), c.words]

/** `commandsOf` as words alone, each substitution's commands ahead of the command they're in. */
export const simpleCommands = (line: string): string[][] => commandsOf(line).flatMap(flat)

/** What runs the command it's given. */
export const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "nice",
  "env",
  "time",
  "nohup",
  "exec",
  "caffeinate",
  "xcrun",
  "taskpolicy",
  "timeout",
  "command",
  "arch",
  "noglob",
])
/** Words that lead a command without being it: a list's keywords, and what runs the rest. */
export const LEADING: ReadonlySet<string> = new Set([
  ...WRAPPERS,
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "!",
  "{",
  "(",
  "builtin",
  "setsid",
  "xargs",
])
export const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash"])

export const nameOf = (word: string): string => word.split("/").at(-1) ?? word

export const isOption = (w: string): boolean => w.startsWith("-") || w.startsWith("+")
export const isNumber = (w: string): boolean => w !== "" && !Number.isNaN(Number(w))

/** A shell assignment's name and value (`B=/Applications/…`). */
export const assignment = (word: string): readonly [string, string] | null => {
  const eq = word.indexOf("=")
  if (eq <= 0) {
    return null
  }
  const name = word.slice(0, eq)
  return /^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ? [name, word.slice(eq + 1)] : null
}

/** What a shell's `-c` runs, among its own options before what it's given. */
export const dashC = (rest: readonly string[]): string | null => {
  const options = rest.findIndex((x) => !isOption(x))
  const own = options === -1 ? rest : rest.slice(0, options)
  const c = own.findIndex(
    (x) => x === "-c" || (!x.startsWith("--") && x.startsWith("-") && x.endsWith("c")),
  )
  return c === -1 ? null : (rest[c + 1] ?? "")
}

/** ssh's options that take a value (`-p 22`, `-o X`). */
const SSH_VALUED = /[BbcDEeFIiJLlmOoPpQRSWw]/u

/**
 * A machine's short name as ssh is given it: no user, port or domain (`u@box.lan:22` is `box`). An
 * IPv4 address stays whole: cut at its first dot, every address on a network was one machine.
 */
export const hostOf = (destination: string): string => {
  const bare = destination.replace(/^ssh:\/\//u, "")
  const host = bare.slice(bare.lastIndexOf("@") + 1)
  const ip = /^\d{1,3}(?:\.\d{1,3}){3}(?=$|:)/u.exec(host)
  return ip === null ? (host.split(/[:.]/u)[0] ?? "").toLowerCase() : ip[0]
}

/**
 * The machine an `ssh` call reaches (as `hostOf` gives it) and the command it runs there, from its
 * words, past wrappers and options: an empty command is a shell reading what it's fed. Null for
 * what isn't an ssh call, or one with no machine.
 */
export const sshCall = (words: readonly string[]): { host: string; command: string } | null => {
  let i = 0
  while (i < words.length) {
    const word = words[i] ?? ""
    const skipped =
      isOption(word) || isNumber(word) || assignment(word) !== null || WRAPPERS.has(nameOf(word))
    if (!skipped) {
      break
    }
    i += 1
  }
  if (nameOf(words[i] ?? "") !== "ssh") {
    return null
  }
  i += 1
  while (i < words.length) {
    const word = words[i] ?? ""
    if (word === "--") {
      i += 1
      break
    }
    if (!word.startsWith("-") || word === "-") {
      break
    }
    // A flag taking a value ends its word (`-p`, `-qp`) with the value next, else holds it (`-oX=y`).
    const flags = word.slice(1)
    const valued = flags.search(SSH_VALUED)
    i += valued === flags.length - 1 ? 2 : 1
  }
  const destination = words[i]
  if (destination === undefined) {
    return null
  }
  return { host: hostOf(destination), command: words.slice(i + 1).join(" ") }
}
