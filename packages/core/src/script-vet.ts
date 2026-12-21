// What a script would fail on at once, found when it's set, on the machine it runs on (the host's
// `vet`, script-host.ts): each local file its run executes directly must exist and be executable,
// and a shell script, its own run or a file it runs, must pass its shell's syntax check (`-n`). On
// Dec 11 one task set three scripts that each died at their first line ("Permission denied" on its
// own .sh twice, zsh's "unmatched '" once), each filing an error, though steered; now scripts_set
// refuses such a script with the problem, and nothing runs.
// The run is read as a shell reads it, roughly: only what's certain is checked. A word with a
// variable (other than $HOME) or a glob, a relative path (a run starts in a folder of its own), and
// a path the run names before it runs it (it may write or chmod it first) are left alone.
// With that comes what in it kills by name, or in a script it runs there, which is refused as in a
// turn's Bash command (switch-ext-kit's kills.ts); a script already set runs on as it was.
import {
  accessSync,
  closeSync,
  constants,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { killsByName, scriptKillsByName } from "switch-ext-kit/kills"

/** A word of a run: its text with quotes taken off and $HOME put in; `dynamic` when that's unknown. */
export interface Word {
  readonly kind: "word"
  readonly value: string
  readonly dynamic: boolean
}
type Token = Word | { readonly kind: "op"; readonly op: string }

const SPACE = new Set([" ", "\t"])
const ENDS = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"])
const GLOB = new Set(["*", "?", "["])
const OPS = new Set([";", "&", "|", "(", ")"])
const DOUBLED = new Set(["&&", "||", ";;", "|&", ";&"])

/** The index past the parenthesis that closes the one at `open`. */
const balanced = (text: string, open: number) => {
  let depth = 0
  for (let j = open; j < text.length; j += 1) {
    if (text[j] === "(") {
      depth += 1
    } else if (text[j] === ")") {
      depth -= 1
      if (depth === 0) {
        return j + 1
      }
    }
  }
  return text.length
}

/** Reads a run into words and operators, a heredoc's body left out. */
class Scanner {
  readonly out: Token[] = []
  private i = 0
  private readonly heredocs: string[] = []
  // The word being read.
  private value = ""
  private dynamic = false

  private readonly text: string
  private readonly home: string

  constructor(text: string, home: string) {
    this.text = text
    this.home = home
  }

  private at(n = 0) {
    return this.text[this.i + n] ?? ""
  }

  /** Past `close` from i + `from`; false when there's none. */
  private through(close: string, from: number) {
    const end = this.text.indexOf(close, this.i + from)
    if (end === -1) {
      return false
    }
    this.i = end + 1
    return true
  }

  /** `$HOME` or `${HOME}` at i, else another expansion, read through. */
  private dollar() {
    const rest = this.text.slice(this.i)
    const m = /^\$(?:HOME\b|\{HOME\})/u.exec(rest)
    if (m) {
      this.value += this.home
      this.i += m[0].length
      return true
    }
    this.dynamic = true
    if (rest.startsWith("$(")) {
      this.i = balanced(this.text, this.i + 1)
      return true
    }
    if (rest.startsWith("${") || rest.startsWith("$'")) {
      return this.through(rest[1] === "{" ? "}" : "'", 2)
    }
    this.i += 1
    return true
  }

  private double() {
    this.i += 1
    while (this.i < this.text.length && this.at() !== '"') {
      const d = this.at()
      if (d === "\\") {
        this.value += this.at(1)
        this.i += 2
      } else if (d === "$") {
        this.dollar()
      } else if (d === "`") {
        this.dynamic = true
        this.through("`", 1)
      } else {
        this.value += d
        this.i += 1
      }
    }
    this.i += 1
    return this.i <= this.text.length
  }

  private single() {
    const end = this.text.indexOf("'", this.i + 1)
    if (end === -1) {
      return false
    }
    this.value += this.text.slice(this.i + 1, end)
    this.i = end + 1
    return true
  }

  /** One part of a word at i: false when the run ends inside it. */
  private part(c: string) {
    if (c === "\\") {
      if (this.at(1) !== "\n") {
        this.value += this.at(1)
      }
      this.i += 2
      return true
    }
    if (c === "'") {
      return this.single()
    }
    if (c === '"') {
      return this.double()
    }
    if (c === "$") {
      return this.dollar()
    }
    if (c === "`") {
      this.dynamic = true
      return this.through("`", 1)
    }
    if (GLOB.has(c)) {
      this.dynamic = true
    }
    this.value += c
    this.i += 1
    return true
  }

  /** A word at i, or null when the run ends inside it. */
  word(): Word | null {
    this.value = ""
    this.dynamic = false
    const start = this.i
    // `~` or `~/` at a word's start is $HOME.
    if (this.at() === "~" && (this.at(1) === "/" || ENDS.has(this.at(1)) || this.at(1) === "")) {
      this.value = this.home
      this.i += 1
    }
    while (this.i < this.text.length && !ENDS.has(this.at())) {
      if (!this.part(this.at())) {
        return null
      }
    }
    return this.i === start ? null : { kind: "word", value: this.value, dynamic: this.dynamic }
  }

  /** A newline, then the bodies of the heredocs it opens, up to each one's delimiter. */
  private newline() {
    this.out.push({ kind: "op", op: "\n" })
    this.i += 1
    for (const delimiter of this.heredocs.splice(0)) {
      while (this.i < this.text.length) {
        const end = this.text.indexOf("\n", this.i)
        const line = this.text.slice(this.i, end === -1 ? this.text.length : end)
        this.i = end === -1 ? this.text.length : end + 1
        if (line.replace(/^\t+/u, "") === delimiter) {
          break
        }
      }
    }
  }

  private heredoc() {
    this.i += this.at(2) === "-" ? 3 : 2
    while (SPACE.has(this.at())) {
      this.i += 1
    }
    const d = this.word()
    if (d === null) {
      return false
    }
    this.heredocs.push(d.value)
    return true
  }

  /** A redirection at i: `>`, `>>`, `<`, `>&2`, `<<<`, a heredoc, a process substitution. */
  private redirection() {
    if (this.text.startsWith("<<<", this.i)) {
      this.i += 3
    } else if (this.text.startsWith("<<", this.i)) {
      return this.heredoc()
    } else if (this.at(1) === "(") {
      // A process substitution: a word nothing runs as a file.
      this.i = balanced(this.text, this.i + 1)
      this.out.push({ kind: "word", value: "", dynamic: true })
      return true
    } else {
      this.i += 1
      while (/[>&|]/u.test(this.at())) {
        this.i += 1
      }
      // `>&2`, `2>&1`: a descriptor, not a file.
      if (this.text[this.i - 1] === "&" && /[\d-]/u.test(this.at())) {
        while (/[\d-]/u.test(this.at())) {
          this.i += 1
        }
        return true
      }
    }
    this.out.push({ kind: "op", op: "redir" })
    return true
  }

  private operator(c: string) {
    if (c === "&" && this.at(1) === ">") {
      // `&>file`, `&>>file`.
      this.i += this.at(2) === ">" ? 3 : 2
      this.out.push({ kind: "op", op: "redir" })
      return
    }
    this.i += DOUBLED.has(this.text.slice(this.i, this.i + 2)) ? 2 : 1
    this.out.push({ kind: "op", op: c })
  }

  private skipComment() {
    const end = this.text.indexOf("\n", this.i)
    this.i = end === -1 ? this.text.length : end
  }

  /** The next token, or false where it can't read on. */
  private step() {
    const c = this.at()
    if (SPACE.has(c)) {
      this.i += 1
    } else if (c === "\\" && this.at(1) === "\n") {
      this.i += 2
    } else if (c === "#") {
      this.skipComment()
    } else if (c === "\n") {
      this.newline()
    } else if (c === "<" || c === ">") {
      return this.redirection()
    } else if (OPS.has(c)) {
      this.operator(c)
    } else {
      const w = this.word()
      if (w === null) {
        return false
      }
      // `2>file`: the 2 is the descriptor.
      if (!(/^\d+$/u.test(w.value) && (this.at() === ">" || this.at() === "<"))) {
        this.out.push(w)
      }
    }
    return true
  }

  scan() {
    while (this.i < this.text.length && this.step()) {
      // Each step reads a token.
    }
    return this.out
  }
}

/** The run's words and operators, a heredoc's body left out. Stops where it can't read on. */
export const tokens = (text: string, home: string): Token[] => new Scanner(text, home).scan()

/** A command the run runs: its word and arguments, and the words of the run before it. */
export interface Command {
  readonly word: Word
  readonly args: readonly Word[]
  readonly before: ReadonlySet<string>
}

const KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
  "}",
  "fi",
  "done",
  "time",
])
/** Commands that run the next one: their options, skipped. */
const PREFIXES = new Set(["exec", "command", "nohup", "env", "nice", "caffeinate", "builtin"])
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/u

/** Finds the commands in a run's tokens. */
class Reader {
  readonly out: Command[] = []
  private readonly seen = new Set<string>()
  private at = 0
  private skip: "line" | "case" | null = null
  private cases = 0

  private readonly all: readonly Token[]

  constructor(all: readonly Token[]) {
    this.all = all
  }

  /** The word after a redirection at `at`: its target, no command. */
  private target() {
    const t = this.all[this.at]
    if (t?.kind === "word") {
      this.seen.add(t.value)
      this.at += 1
    }
  }

  private op(op: string) {
    if (this.skip === "line" && (op === "\n" || op === ";")) {
      this.skip = null
    }
    if (op === "redir") {
      this.target()
    }
  }

  /** A word inside a for line or a case, where nothing is known to run. */
  private skipped(w: Word) {
    if (this.skip === "case") {
      if (w.value === "case") {
        this.cases += 1
      } else if (w.value === "esac") {
        this.cases -= 1
        this.skip = this.cases === 0 ? null : "case"
      }
    }
  }

  /** A command's arguments from `at`, redirections' targets left out, to the operator that ends it. */
  private args() {
    const args: Word[] = []
    for (let t = this.all[this.at]; t !== undefined; t = this.all[this.at]) {
      if (t.kind === "op" && t.op !== "redir") {
        break
      }
      this.at += 1
      if (t.kind === "op") {
        this.target()
      } else {
        this.seen.add(t.value)
        args.push(t)
      }
    }
    return args
  }

  /** A prefix's options and assignments, up to the command it runs. */
  private prefixed() {
    for (let n = this.all[this.at]; n?.kind === "word"; n = this.all[this.at]) {
      if (!(n.value.startsWith("-") || ASSIGNMENT.test(n.value) || /^\d+$/u.test(n.value))) {
        break
      }
      this.seen.add(n.value)
      this.at += 1
    }
  }

  /** A word where a command starts. */
  private start(w: Word) {
    if (KEYWORDS.has(w.value) || ASSIGNMENT.test(w.value)) {
      return
    }
    if (w.value === "for" || w.value === "select" || w.value === "function") {
      this.skip = "line"
    } else if (w.value === "case") {
      this.skip = "case"
      this.cases = 1
    } else if (PREFIXES.has(w.value)) {
      this.prefixed()
    } else if (w.dynamic) {
      this.args()
    } else {
      const before = new Set(this.seen)
      this.out.push({ word: w, args: this.args(), before })
    }
  }

  read() {
    for (let t = this.all[this.at]; t !== undefined; t = this.all[this.at]) {
      this.at += 1
      if (t.kind === "op") {
        this.op(t.op)
      } else if (this.skip === null) {
        this.start(t)
      } else {
        this.skipped(t)
      }
      if (t.kind === "word") {
        this.seen.add(t.value)
      }
    }
    return this.out
  }
}

/** The commands a run runs, where it's certain what they are; none inside a case. */
export const commands = (text: string, home: string): Command[] =>
  new Reader(tokens(text, home)).read()

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"])
/** Interpreters whose first argument, a path, is a file that must be there. */
const READERS = new Set([
  "python",
  "python3",
  "node",
  "bun",
  "ruby",
  "perl",
  "osascript",
  "deno",
  "php",
])

export interface VetOptions {
  readonly home: string
  /** A program by name on the scripts' PATH, or null. */
  readonly which: (name: string) => string | null
  /** A shell's syntax check (`-n`) of a script file: its complaint, or null when it reads. */
  readonly syntax: (shell: string, file: string) => Promise<string | null>
}

/** A file's first line's `#!` program and arguments, or null when it has none. */
const shebang = (first: string): string[] | null =>
  first.startsWith("#!")
    ? first
        .slice(2)
        .trim()
        .split(/\s+/u)
        .filter((s) => s !== "")
    : null

const exists = (p: string) => {
  try {
    statSync(p)
    return true
  } catch {
    return false
  }
}

/** The program a `#!` runs: `env`'s program by name on PATH. */
const interpreter = (
  line: readonly string[],
  which: (name: string) => string | null,
): { readonly name: string; readonly path: string | null } => {
  const [program = "", ...rest] = line
  if (path.basename(program) === "env") {
    const named = rest.find((a) => !a.startsWith("-") && !ASSIGNMENT.test(a)) ?? ""
    return { name: named, path: named === "" ? null : which(named) }
  }
  return { name: program, path: exists(program) ? program : null }
}

/** A file's start: up to 512 bytes. */
const head = (p: string) => {
  const fd = openSync(p, "r")
  try {
    const buf = Buffer.alloc(512)
    return buf.subarray(0, readSync(fd, buf, 0, 512, 0))
  } finally {
    closeSync(fd)
  }
}

/** Syntax-check a shell script file, by its shell's name and path. */
const checkShell = async (shell: string, program: string, file: string, options: VetOptions) => {
  const said = await options.syntax(program, file)
  return said === null ? null : `${file} doesn't parse as ${shell} (${shell} -n): ${said}`
}

/** What's wrong with a file to execute before it's read: it's missing, a folder, or not executable. */
const unrunnable = (file: string) => {
  try {
    if (!statSync(file).isFile()) {
      return `${file} isn't a file`
    }
  } catch {
    return `${file} doesn't exist`
  }
  try {
    accessSync(file, constants.X_OK)
    accessSync(file, constants.R_OK)
  } catch {
    return `${file} isn't executable (no x bit: chmod +x it, or run it with its interpreter)`
  }
  return null
}

/** A file the run executes itself: there, executable, its #! program there, and if a shell script, parses. */
const checkExecuted = async (file: string, options: VetOptions): Promise<string | null> => {
  const wrong = unrunnable(file)
  if (wrong !== null) {
    return wrong
  }
  const start = head(file)
  const line = shebang(start.toString("utf-8").split("\n")[0] ?? "")
  if (line === null) {
    // A program, or a script with no #!, which a shell runs as sh.
    const binary = start.includes(0) || start.subarray(0, 4).toString("latin1") === "\u007FELF"
    return binary ? null : await checkShell("sh", "/bin/sh", file, options)
  }
  const program = interpreter(line, options.which)
  if (program.path === null) {
    return `${file}'s #! program ${program.name} isn't on this machine`
  }
  const shell = path.basename(program.name)
  return SHELLS.has(shell) ? await checkShell(shell, program.path, file, options) : null
}

/** A path a word names that's certain: absolute once $HOME is in. */
const certain = (w: Word | undefined) =>
  w !== undefined && !w.dynamic && path.isAbsolute(w.value) ? w.value : null

/** The script an interpreter runs: its first argument that isn't an option, unless it runs `-c`. */
const scriptArg = (args: readonly Word[], shell: boolean) => {
  for (const [n, a] of args.entries()) {
    // `-c` runs its text; python -m, node -e, … run no file.
    const inline = shell ? /^-\w*c/u.test(a.value) : /^-[mec]$/u.test(a.value)
    if (a.dynamic || inline) {
      return null
    }
    if (!a.value.startsWith("-") && !(a.value === "run" && n === 0)) {
      return a
    }
  }
  return null
}

/** A check to make for a command, or null when there's nothing certain to check. */
type Check = () => Promise<string | null>

/** The check a command gets: of the file it executes, or of the script it gives an interpreter. */
const checkOf = (c: Command, options: VetOptions, done: Set<string>): Check | null => {
  const name = path.basename(c.word.value)
  const named = certain(c.word)
  const shell = SHELLS.has(name)
  const reader = shell || READERS.has(name)
  if (named !== null && !reader) {
    if (c.before.has(named) || done.has(named)) {
      return null
    }
    done.add(named)
    return async () => await checkExecuted(named, options)
  }
  if (named !== null && !exists(named)) {
    return async () => await Promise.resolve(`${named} isn't on this machine`)
  }
  const bare = named !== null || !c.word.value.includes("/")
  const file = reader && bare ? certain(scriptArg(c.args, shell) ?? undefined) : null
  if (file === null || c.before.has(file) || done.has(file)) {
    return null
  }
  done.add(file)
  const program = named ?? options.which(name)
  return async () => {
    if (!exists(file)) {
      return `${file} doesn't exist`
    }
    return shell && program !== null ? await checkShell(name, program, file, options) : null
  }
}

/** A shell's check of the run's own text, from a file named `run` in a folder made for it. */
const checkRun = async (shell: string, run: string, options: VetOptions) => {
  const dir = mkdtempSync(path.join(tmpdir(), "switch-vet-"))
  try {
    const file = path.join(dir, "run")
    writeFileSync(file, run)
    const said = await options.syntax(shell, file)
    return said === null ? null : said.replaceAll(file, "run")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** The run's own check by its #! (sh with none); `shell` false when it's another language's. */
const checkOwn = async (run: string, options: VetOptions) => {
  const own = shebang(run.split("\n")[0] ?? "") ?? ["/bin/sh"]
  const program = interpreter(own, options.which)
  if (program.path === null) {
    return { shell: false, problem: `The run's #! program ${program.name} isn't on this machine` }
  }
  const name = path.basename(program.name)
  if (!SHELLS.has(name)) {
    return { shell: false, problem: null }
  }
  const said = await checkRun(program.path, run, options)
  return {
    shell: true,
    problem: said === null ? null : `The run doesn't parse as ${name} (${name} -n): ${said}`,
  }
}

/** The script a command runs, by its path or by a shell, unless the run may have written it first. */
const scriptOf = (c: Command) => {
  const name = path.basename(c.word.value)
  const script = SHELLS.has(name) ? scriptArg(c.args, true) : c.word
  const file = READERS.has(name) ? null : certain(script ?? undefined)
  return file === null || c.before.has(file) ? null : file
}

/** What's wrong with a script as it's set, on this machine. */
export interface Vetted {
  /** What would fail at once: none when it's fine. */
  readonly problems: readonly string[]
  /** What kills by name in it, or in a script it runs, as its refusal's subject; null for nothing. */
  readonly kills: string | null
}

/** What would fail at once in a script with this run, or kills by name in it, on this machine. */
export const vet = async (run: string, options: VetOptions): Promise<Vetted> => {
  const own = await checkOwn(run, options)
  const done = new Set<string>()
  // Another language's run isn't read as a shell's.
  const all = own.shell ? commands(run, options.home) : []
  const checks = all.map((c) => checkOf(c, options, done)).filter((c) => c !== null)
  const found = await Promise.all(checks.map(async (check) => await check()))
  const kills = [
    scriptKillsByName(run.replaceAll(/\$\{HOME\}|\$HOME\b/gu, options.home)),
    // Each script it runs, as a command that runs it is read.
    ...all.map(scriptOf).map((file) => (file === null ? null : killsByName(`sh '${file}'`))),
  ]
  return {
    problems: [own.problem, ...found].filter((p) => p !== null),
    kills: kills.find((k) => k !== null) ?? null,
  }
}

/** A shell's `-n` over a script file, by a process: its complaint, or null when it reads. */
export const shellSyntax = async (shell: string, file: string) => {
  const child = Bun.spawn([shell, "-n", file], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "/" },
  })
  const timer = setTimeout(() => {
    child.kill()
  }, 5000)
  try {
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()])
    // Cut off: unknown, so not a problem.
    if (child.signalCode !== null || code === 0) {
      return null
    }
    return err.trim().replaceAll("\n", "; ") || `exit ${code}`
  } finally {
    clearTimeout(timer)
  }
}
