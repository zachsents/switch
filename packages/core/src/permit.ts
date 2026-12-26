// What Claude Code asks approval for goes to no one in a turn (`--permission-prompts none`), even
// with every permission given: its own check of a shell command for a dangerous delete is above any
// mode or rule. It asks when it can't be sure where an `rm` lands (a wildcard after a `cd`, a bare
// variable, the folder the shell stands in or stood in as the command began) or can't read the
// command for certain (zsh's `${(f)…}`, some here-documents), deletes or not. From Dec 21 to 26 it
// stopped 128 commands, most deleting nothing, and tasks left their scratch behind. A
// PermissionRequest hook is what may answer instead (`switch guard --permit`), so this does, for two
// kinds alone: a command whose every part only looks, and a delete placed whole in the work's own
// scratch folder. The rest stays refused, with the way that's allowed in the reason. It reads one
// list of what's let through, never a list of what's dangerous: what it doesn't know is refused.
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs"
import path from "node:path"
import { assignment, commandsOf } from "switch-ext-kit/shell"
import type { SimpleCommand } from "switch-ext-kit/shell"
import { resolved } from "switch-ext-kit/wipe"

export interface Asked {
  /** The work the session is (SWITCH_WORK). */
  readonly work: string
  /** Where its shell stands as the command starts. */
  readonly cwd: string
  readonly home: string
  /** When the session began (ms), null when that isn't known. */
  readonly began: number | null
}

const DELETES = /\b(?:rm|rmdir|unlink|shred|srm|trash)\b|-delete\b/u
/** Another task's folder in ~/scratch, named by its id. */
const TASK = /^task-[0-9a-f]{12}$/u
/** Variables that change what a command's name runs, or where a relative path starts. */
const STEERS =
  /^(?:PATH|path|IFS|ENV|HOME|PWD|OLDPWD|SHELL|EDITOR|VISUAL|PAGER|CDPATH|cdpath|FPATH|fpath|ZDOTDIR|(?:LESS|GIT_|LD_|DYLD_|BASH_|ZSH).*)$/u

const any = () => true
const none = (args: readonly string[]) => args.length === 0
const without = (refused: RegExp) => (args: readonly string[]) => !args.some((a) => refused.test(a))

/** A sed script that only prints or substitutes: one `10,20p`, or one `s/…/…/` with no `w` or `e`. */
const sedScript = (script: string) => {
  if (/^(?:\d+|\$)?(?:,(?:\d+|\$))?[pd]$/u.test(script)) {
    return true
  }
  const [s, mark = ""] = script
  if (s !== "s" || !/[^\w\s\\;{}]/u.test(mark) || /[;\n{}]/u.test(script)) {
    return false
  }
  const parts = script.replaceAll(/\\./gu, "").split(mark)
  return parts.length === 4 && /^[gIip\d]*$/u.test(parts[3] ?? "")
}

const sed = (args: readonly string[]) => {
  const words = args.filter((a) => !/^-[nEr]+$/u.test(a))
  return !words.some((a) => a.startsWith("-")) && sedScript(words[0] ?? "")
}

const GIT = new Set(
  "blame cat-file describe diff grep log ls-files ls-tree merge-base rev-list rev-parse show status".split(
    " ",
  ),
)

const git = (args: readonly string[]) => {
  const rest = args[0] === "-C" ? args.slice(2) : args
  return GIT.has(rest[0] ?? "") && without(/^(?:--output|--ext-diff|--textconv|--open|-O)/u)(rest)
}

/** What only looks, each with what its arguments must be. */
const LOOKS: ReadonlyMap<string, (args: readonly string[]) => boolean> = new Map([
  ...[
    ..."basename cat cd cmp comm cut df diff dirname du echo false file grep head jq ls lsof".split(
      " ",
    ),
    ..."nl paste pgrep print printf ps pwd read readlink realpath seq shasum stat tail test".split(
      " ",
    ),
    ..."tr true type uptime vm_stat wc which whence [ [[ :".split(" "),
  ].map((name) => [name, any] as const),
  ["awk", without(/system|getline|[|>@]|^-(?!F|v)/u)],
  ["command", (args) => /^-[vV]$/u.test(args[0] ?? "")],
  ["date", (args) => args.every((a) => /^(?:\+|-u$)/u.test(a))],
  ["find", without(/^-(?:exec|ok|delete|fprint|fls)/u)],
  ["git", git],
  ["log", (args) => args[0] === "show"],
  ["memory_pressure", (args) => none(args) || args.join(" ") === "-Q"],
  // Makes a folder at most.
  ["mkdir", any],
  ["pmset", (args) => args[0] === "-g"],
  ["rg", without(/^--(?:pre|hostname-bin)/u)],
  ["sed", sed],
  ["sort", without(/^(?:-[^-]*o|--output|--compress)/u)],
  ["sysctl", without(/[=]|^-[^-]*[wf]/u)],
  // A second operand is where it writes.
  ["uniq", (args) => args.every((a) => a.startsWith("-"))],
])

/** What leads a command in a loop or a test, and what closes one. */
const LEADS = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time"])
const CLOSES = new Set(["done", "fi", "}"])

const flat = (c: SimpleCommand): readonly (readonly string[])[] => [
  ...c.inner.flatMap(flat),
  c.words,
]

/** What a command runs, past what leads it and the variables it sets; null when it sets one that steers. */
const runs = (words: readonly string[]) => {
  let at = 0
  while (at < words.length) {
    const word = words[at] ?? ""
    const set = assignment(word)
    if (set !== null && STEERS.test(set[0])) {
      return null
    }
    if (set === null && !LEADS.has(word)) {
      break
    }
    at += 1
  }
  return words.slice(at)
}

const looks = (words: readonly string[]) => {
  const run = runs(words)
  if (run === null) {
    return false
  }
  const [program, ...args] = run
  if (program === undefined || program === "for" || (CLOSES.has(program) && none(args))) {
    return true
  }
  return LOOKS.get(program)?.(args) === true
}

/** Whether a command writes a file by redirecting to it, or holds a here-document; `/dev/null` is neither. */
const writes = (command: string) =>
  /[>]|<</u.test(
    command.replaceAll(/(?:\d|&)?>{1,2}\s*(?:&\d|&-|\/dev\/null)(?=[\s;|&)]|$)/gu, " "),
  )

/** The work's scratch folder a path lies in, or is: its name, or null when it isn't the work's own. */
const ownFolder = (target: string, asked: Asked, root: string) => {
  const rel = path.relative(root, target)
  const top = rel.split(path.sep)[0] ?? ""
  if (rel === "" || top === ".." || path.isAbsolute(rel)) {
    return null
  }
  if (top === asked.work) {
    return top
  }
  // One it named itself: its shell stands in it, and it was made since the session began.
  const folder = path.join(root, top)
  const here = resolved(asked.cwd)
  const inIt = here === folder || here.startsWith(`${folder}/`)
  if (TASK.test(top) || !inIt || asked.began === null) {
    return null
  }
  const born = statSync(folder, { throwIfNoEntry: false })?.birthtimeMs ?? 0
  return born >= asked.began ? top : null
}

const isDir = (at: string) => statSync(at, { throwIfNoEntry: false })?.isDirectory() === true

/** `word` with the variables set before it and the home folder in it, or null when it holds more. */
const expanded = (word: string, vars: ReadonlyMap<string, string>, home: string) => {
  const tilde = word === "~" || word.startsWith("~/") ? home + word.slice(1) : word
  const out = tilde.replaceAll(
    /\$(?:\{(?<braced>\w+)(?::\?)?\}|(?<bare>\w+))/gu,
    (all, braced: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare ?? ""
      return name === "HOME" ? home : (vars.get(name) ?? all)
    },
  )
  // zsh reads `$d[1]` and `$d:h` as parts of `$d`, and `=ls` as where ls is: none is let through.
  return /\$\w+\[/u.test(word) || !/^[\w./+@,*?[\]-]+$/u.test(out) ? null : out
}

/** Why a delete's target isn't sure to be in the work's own scratch, from each folder it may start in; null when it is. */
const strays = (target: string, starts: readonly string[], asked: Asked, root: string) => {
  const parts = target.split("/")
  const wild = parts.findIndex((p) => /[*?[\]]/u.test(p))
  if (wild !== -1 && wild !== parts.length - 1) {
    return `\`${target}\` has a wildcard before its last part`
  }
  // `a/link/..` isn't where it reads; only leading ones, from a real folder, are.
  if (parts.some((p, i) => p === ".." && parts.slice(0, i).some((q) => q !== ".."))) {
    return `\`${target}\` goes back up through \`..\``
  }
  const stray = starts
    .map((start) => resolved(target, start))
    .find((at) => ownFolder(at, asked, root) === null)
  return stray === undefined ? null : `${stray} isn't this work's own scratch`
}

/** A command that deletes, read step by step. */
interface Steps {
  readonly asked: Asked
  /** ~/scratch, resolved. */
  readonly root: string
  readonly vars: Map<string, string>
  /** Every folder the shell may stand in now. */
  starts: readonly string[]
  /** Only what comes first is sure to run: past it, a `cd` may not have, and a variable may be unset. */
  sure: boolean
  deletes: number
}

const deleting = (args: readonly string[], s: Steps): string | null => {
  s.deletes += 1
  s.sure = false
  for (const arg of args.filter((a) => !/^-[rRfvd]+$/u.test(a) && a !== "--")) {
    const target = expanded(arg, s.vars, s.asked.home)
    const why =
      target === null || target.startsWith("-")
        ? `\`${arg}\` can't be known before it runs`
        : strays(target, s.starts, s.asked, s.root)
    if (why !== null) {
      return why
    }
  }
  return null
}

const moving = (args: readonly string[], inPipe: boolean, s: Steps): string | null => {
  const to = args.length > 1 ? null : expanded(args[0] ?? "~", s.vars, s.asked.home)
  const there = to === null ? [] : s.starts.map((start) => path.resolve(start, to))
  if (inPipe || there.length === 0 || !there.every(isDir)) {
    return `where \`cd ${args.join(" ")}\` leads can't be known before it runs`
  }
  const real = there.map((t) => realpathSync(t))
  s.starts = s.sure ? real : [...s.starts, ...real]
  return null
}

const setting = (name: string, given: string, inPipe: boolean, s: Steps): string | null => {
  const known = s.sure && !inPipe && !s.vars.has(name) && !STEERS.test(name)
  const value = known ? expanded(given, s.vars, s.asked.home) : null
  if (value === null || /[*?[\]]/u.test(value)) {
    return `what \`${name}\` holds can't be known before it runs`
  }
  s.vars.set(name, value)
  return null
}

const stepAstray = (words: readonly string[], inPipe: boolean, s: Steps): string | null => {
  const [program = "", ...args] = words
  if (program === "rm" || program === "rmdir") {
    return deleting(args, s)
  }
  if (program === "cd") {
    return moving(args, inPipe, s)
  }
  const set = args.length === 0 ? assignment(program) : null
  if (set !== null) {
    return setting(set[0], set[1], inPipe, s)
  }
  s.sure = false
  return LOOKS.get(program)?.(args) === true ? null : `it also runs \`${program}\``
}

/**
 * Why a command that deletes can't be let through, or null: it runs straight down, its other parts
 * only look, and each target is known now and lies in the work's own scratch, wherever a `cd` in it
 * that may not run would leave it.
 */
const deletesAstray = (command: string, asked: Asked): string | null => {
  const plain = command.replaceAll(/\$\{\w+(?::\?)?\}/gu, "")
  if (/[(){}`\\#]|\|\||["']~/u.test(plain) || /(?<![>&])&(?![>&\d])/u.test(plain)) {
    return "the delete is in a command that isn't plain steps, one after another"
  }
  const s: Steps = {
    asked,
    root: resolved(path.join(asked.home, "scratch")),
    vars: new Map(),
    starts: [resolved(asked.cwd)],
    sure: true,
    deletes: 0,
  }
  const commands = commandsOf(command)
  for (const [i, { words, piped }] of commands.entries()) {
    // Beside a pipe, a `cd` or a variable holds in a shell of its own.
    const why = stepAstray(words, piped || commands[i + 1]?.piped === true, s)
    if (why !== null) {
      return why
    }
  }
  // Every word that names a delete is one read above, not one in a quote or handed to a program.
  const named = [...command.matchAll(new RegExp(DELETES, "gu"))].length
  return s.deletes > 0 && named === s.deletes ? null : "a delete in it is handed to something else"
}

/**
 * Why a command Claude Code asked approval for stays refused, with the allowed way to do it, or null
 * when it may run: every part of it only looks, or it deletes only in the work's own scratch.
 */
export const permitRefusal = (command: string, asked: Asked): string | null => {
  if (DELETES.test(command)) {
    const why = writes(command)
      ? "it names a delete and writes a file or holds a here-document"
      : deletesAstray(command, asked)
    return why === null
      ? null
      : `Refused: nobody can approve a prompt here, and ${why}. To delete what this work made: a call of its own holding only the delete (the rest goes in another), each whole path written out (\`rm -rf ${asked.home}/scratch/<folder>/<name>\`), a wildcard only in the last part, no loop or bare variable (\`"\${d:?}"/…\`); if the shell stands in that folder, \`cd ~\` in a call before it. An edit that only names a delete: the Edit or Write tool. Anything this work didn't make, or you aren't sure of: don't delete it another way, put the exact command in the user's queue as an item.`
  }
  // Which of zsh's flags split a list, which reads the same without them.
  const read = command.replaceAll(/(?<=\$\{)\(@?[fFoOu]+@?\)/gu, "")
  const sure = !writes(read) && commandsOf(read).flatMap(flat).every(looks)
  return sure
    ? null
    : `Refused: nobody can approve a prompt here, and this can't be read for certain as the shell will run it, so a delete in it can't be ruled out. Send it again in syntax bash and zsh both read: a list through \`… | while IFS= read -r f; do …; done\`, not \`\${(f)…}\`; an edit with the Edit tool, or its script saved with Write and then run, not a here-document. A check that only looks goes in a call of its own.`
}

/** When a session began (ms), by the first time its transcript holds; null when it holds none. */
export const beganAt = (transcript: string | undefined): number | null => {
  if (transcript === undefined) {
    return null
  }
  try {
    const file = openSync(transcript, "r")
    try {
      const head = Buffer.alloc(256 * 1024)
      const text = head.toString("utf-8", 0, readSync(file, head, 0, head.length, 0))
      const at = /"timestamp":"(?<at>[^"]+)"/u.exec(text)?.groups?.at
      return at === undefined ? null : Temporal.Instant.from(at).epochMilliseconds
    } finally {
      closeSync(file)
    }
  } catch {
    return null
  }
}
