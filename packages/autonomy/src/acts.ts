// What a call does, apart from the text it carries. A triggered memory's words are looked for in the
// first when it may hold the call: of a day's 521 held calls (Dec 30), most matched a word inside a
// page's body, a file written by a heredoc, a commit message, a search pattern or a link, and came
// again as they were. The text still counts for showing a memory beside the call.
//
// A shell command loses what it only writes down, prints or looks for: heredocs into files, messages,
// echoed words, grep's patterns, comments. A program it runs from a heredoc, or writes and then runs,
// stays, less its long strings. What can't be read for sure stays whole.
import { field, text } from "./json.ts"

/** Text this long, or on several lines, is something carried (a body, a note), not an instruction. */
const LONG = 200

const SHELL = /^(?:ba|z|da|k)?sh$/u
/** Programs that run what they're given on stdin as commands of their own. */
const READS_COMMANDS =
  /(?:^|[\s/|;&(])(?:(?:ba|z|da|k)?sh|ssh|psql|sqlite3|mysql|mongosh|redis-cli|at|crontab)(?=$|[\s|;&)<])/u
/** Programs that run a script given on stdin. */
const READS_CODE =
  /(?:^|[\s/|;&(])(?:python[\d.]*|node|bun|deno|ruby|perl|php|osascript|swift|uv|cadpy)(?=$|[\s|;&)<])/u
/** Files nothing runs. */
const DOCUMENT = /\.(?:md|txt|json|ya?ml|toml|html|css|csv|patch|diff|log|swift|rs)$/u
/** Words before the program itself. */
const LEADS = new Set(
  "sudo nice time env exec command nohup caffeinate do then else elif if while until ! { ( builtin".split(
    " ",
  ),
)
const PRINTS = new Set(["echo", "printf"])
const SEARCHES = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "jq"])
/** Options whose value is a message. */
const SAYS =
  /^(?:-[a-z]*m|--(?:message|body|title|notes|subject|description|comment|field|raw-field))$/u
const SAYS_JOINED = /^--(?:message|body|title|notes|subject|description|comment)=/u

interface Word {
  readonly from: number
  readonly to: number
  readonly text: string
  /** Quoted, with nothing in it the shell would run. */
  readonly inert: boolean
}

interface Heredoc {
  readonly head: string
  readonly from: number
  readonly to: number
}

type Span = readonly [from: number, to: number]

const without = (from: string, spans: readonly Span[]) => {
  let out = ""
  let at = 0
  for (const [a, b] of spans.toSorted((x, y) => x[0] - y[0])) {
    if (a >= at) {
      out += `${from.slice(at, a)} `
    }
    at = Math.max(at, b)
  }
  return out + from.slice(at)
}

/** The bodies of a command's heredocs, each with the line that starts it. */
const heredocsOf = (command: string) => {
  const found: Heredoc[] = []
  const lines = command.split("\n")
  const starts: number[] = []
  let at = 0
  for (const l of lines) {
    starts.push(at)
    at += l.length + 1
  }
  for (let i = 0; i < lines.length; i += 1) {
    const head = lines[i] ?? ""
    for (const m of head.matchAll(/(?<!<)<<(?<dash>-?)\s*(?<q>["']?)(?<end>[A-Za-z_]\w*)\k<q>/gu)) {
      const end = m.groups?.end ?? ""
      const dash = m.groups?.dash === "-"
      const from = i + 1
      let to = from
      while (to < lines.length && (dash ? lines[to]?.trimStart() : lines[to]) !== end) {
        to += 1
      }
      // One that never ends is no heredoc I can read.
      if (to < lines.length) {
        found.push({ head, from: starts[from] ?? 0, to: starts[to] ?? 0 })
        i = to
      }
    }
  }
  return found
}

/** A program's text less its long strings and comment lines: what it writes, not what it does. */
const codeActs = (code: string) =>
  code
    .replaceAll(/"""[\s\S]*?"""|'''[\s\S]*?'''|`[^`]*`/gu, (s) =>
      s.length > LONG || s.includes("\n") ? '""' : s,
    )
    .replaceAll(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/gu, (s) => (s.length > LONG ? '""' : s))
    .replaceAll(/^\s*(?:#|\/\/|\*|\/\*).*$/gmu, "")

/** Where the quote opened at `at` closes, or null when it never does. */
const quoteEnd = (command: string, at: number) => {
  const quote = command[at]
  let to = at + 1
  while (to < command.length && command[to] !== quote) {
    to += quote === '"' && command[to] === "\\" ? 2 : 1
  }
  return to < command.length ? to : null
}

/** A command's quoted parts, comments and what's between them, in order; null for an open quote. */
const partsOf = (command: string) => {
  const parts: { kind: "quote" | "comment" | "char"; from: number; to: number }[] = []
  let at = 0
  while (at < command.length) {
    const c = command[at] ?? ""
    let kind: "quote" | "comment" | "char" = "char"
    let to = at + 1
    if (c === "'" || c === '"') {
      const end = quoteEnd(command, at)
      if (end === null) {
        return null
      }
      kind = "quote"
      to = end + 1
    } else if (c === "\\") {
      to = Math.min(at + 2, command.length)
    } else if (c === "#" && (at === 0 || /[\s;&|()]/u.test(command[at - 1] ?? ""))) {
      const end = command.indexOf("\n", at)
      kind = "comment"
      to = end === -1 ? command.length : end
    }
    parts.push({ kind, from: at, to })
    at = to
  }
  return parts
}

/** Whether the `&` at `at` parts two commands, rather than a redirect's (`2>&1`, `&>`). */
const parting = (command: string, at: number) => command[at - 1] !== ">" && command[at + 1] !== ">"

const runsInside = (part: string) =>
  !part.startsWith("'") && (part.includes("$(") || part.includes("`"))

/**
 * A command's simple commands, each as its words, and its comments; null when a quote never closes.
 * `piped` says what it prints goes into the next.
 */
const segmentsOf = (command: string) => {
  const parts = partsOf(command)
  if (parts === null) {
    return null
  }
  const segments: { words: Word[]; piped: boolean }[] = []
  let words: Word[] = []
  let from = -1
  let quoted = false
  const endWord = (to: number) => {
    if (from !== -1) {
      const word = command.slice(from, to)
      words.push({ from, to, text: word, inert: quoted && !runsInside(word) })
    }
    from = -1
    quoted = false
  }
  const endSegment = (to: number, piped: boolean) => {
    endWord(to)
    if (words.length > 0) {
      segments.push({ words, piped })
    }
    words = []
  }
  for (const part of parts) {
    const c = command.slice(part.from, part.to)
    if (part.kind === "comment" || c === " " || c === "\t") {
      endWord(part.from)
    } else if (c === "|") {
      endSegment(part.from, command[part.from + 1] !== "|" && command[part.from - 1] !== "|")
    } else if (/^[;\n()]$/u.test(c) || (c === "&" && parting(command, part.from))) {
      endSegment(part.from, false)
    } else {
      from = from === -1 ? part.from : from
      quoted ||= part.kind === "quote"
    }
  }
  endSegment(command.length, false)
  const comments = parts.filter((x) => x.kind === "comment").map((x): Span => [x.from, x.to])
  return { segments, comments }
}

const programOf = (words: readonly Word[]) => {
  const at = words.findIndex((w) => !LEADS.has(w.text) && !/^\w+=/u.test(w.text))
  return { at, name: (words[at]?.text ?? "").split("/").at(-1) ?? "" }
}

/** The words of a simple command that only say something: a message, what's printed, a pattern. */
const saidIn = (words: readonly Word[], piped: string | null): readonly Span[] => {
  const { at, name } = programOf(words)
  const args = words.slice(at + 1)
  if (PRINTS.has(name)) {
    // Printed into a program that runs it, it's a command.
    const runs =
      piped !== null &&
      (SHELL.test(piped) ||
        READS_COMMANDS.test(piped) ||
        READS_CODE.test(piped) ||
        piped === "xargs")
    return runs ? [] : args.filter((w) => w.inert).map((w) => [w.from, w.to])
  }
  if (SEARCHES.has(name) || (name === "git" && args.some((w) => w.text === "grep"))) {
    return args.filter((w) => w.inert).map((w) => [w.from, w.to])
  }
  return args.flatMap((w, i): Span[] =>
    w.inert && (SAYS.test(args[i - 1]?.text ?? "") || SAYS_JOINED.test(w.text))
      ? [[w.from, w.to]]
      : [],
  )
}

/** A shell command, less the text it only writes, prints or looks for. */
export const shellActs = (command: string): string => {
  if (/^#!.*(?:python|node|bun|ruby|perl|osascript|swift)/u.test(command)) {
    return codeActs(command)
  }
  const docs = heredocsOf(command)
  const around = without(
    command,
    docs.map((d) => [d.from, d.to]),
  )
  const kept = docs.flatMap((d) => {
    const body = command.slice(d.from, d.to)
    const into = /(?:>{1,2}|\btee(?:\s+-a)?)\s*["']?(?<file>[^\s"'<>|;&]+)/u.exec(
      d.head.replaceAll(/<<-?\s*["']?\w+["']?/gu, " "),
    )?.groups?.file
    const name = into?.split("/").at(-1) ?? ""
    // `cat > f <<E` only writes it, unless the command goes on to use it.
    const writes = /(?:^|[\s;&|(])(?:cat|tee)\b/u.test(d.head) && into !== undefined
    if (writes) {
      return name !== "" && !DOCUMENT.test(name) && around.split(name).length > 2
        ? [
            /\.(?:sh|bash|zsh|command|sql)$/u.test(name) || !name.includes(".")
              ? shellActs(body)
              : codeActs(body),
          ]
        : []
    }
    if (READS_COMMANDS.test(d.head)) {
      return [shellActs(body)]
    }
    return READS_CODE.test(d.head) ? [codeActs(body)] : []
  })
  const read = segmentsOf(around)
  const said =
    read === null
      ? []
      : [
          ...read.comments,
          ...read.segments.flatMap((s, i) => {
            const next = s.piped ? read.segments[i + 1] : undefined
            return saidIn(s.words, next === undefined ? null : programOf(next.words).name)
          }),
        ]
  return [without(around, said), ...kept].join("\n")
}

/** Fields that hold a shell command, and a page's or a program's own code. */
const SHELLS = new Set(["command", "run", "cmd", "setup"])
const CODES = new Set(["code", "js", "script"])
/** Fields that hold what's said or written, however short. */
const CARRIES = new Set(
  "old new old_string new_string new_source content contents body note notes why reason html markdown jot description edits replacements files goal next_step message".split(
    " ",
  ),
)

/** A link's address without what follows it: a query's fields are the site's words. */
const bareLinks = (s: string) => s.replaceAll(/(?<at>https?:\/\/[^\s"'?#]+)[?#][^\s"']*/gu, "$<at>")

const leaves = (v: unknown, key: string, speaks: boolean, ops: boolean): readonly string[] => {
  if (typeof v === "string") {
    if (SHELLS.has(key)) {
      return [shellActs(v)]
    }
    if (speaks) {
      return [v]
    }
    if (CODES.has(key)) {
      return [bareLinks(codeActs(v))]
    }
    const carried =
      CARRIES.has(key) || (key === "text" && !ops) || v.length > LONG || v.includes("\n")
    return carried ? [] : [bareLinks(v)]
  }
  if (Array.isArray(v)) {
    return v.flatMap((x) => leaves(x, key, speaks, ops))
  }
  if (typeof v !== "object" || v === null) {
    return typeof v === "number" || typeof v === "boolean" ? [String(v)] : []
  }
  if (!speaks && CARRIES.has(key)) {
    return []
  }
  return Object.entries(v).flatMap(([k, x]) => {
    const inner = leaves(x, k, speaks, "op" in v)
    return inner.length === 0 ? [] : [`${k}: ${inner.join(" ")}`]
  })
}

/**
 * What a call to `tool` does: the tool and its instructions, without the text it carries. A call
 * that speaks for the user is its words, so they stay.
 */
export const acts = (tool: string, input: unknown, speaks = false): string => {
  if (tool === "Bash") {
    return shellActs(text(field(input, "command")))
  }
  return leaves(input, "", speaks, false).join("\n")
}

/** A shell command that can't be taken back: a delete, a forced push, history or a table dropped. */
const LASTING_SHELL =
  /(?:^|[\s;&|('"`])(?:rm\s+(?:-\S+\s+)*-\w*[rf]|rmdir\s|shred\s|trash\s|git\s.*?(?:clean\s+-|worktree\s+remove|branch\s+(?:-\S+\s+)*-d|reset\s+--hard|push\s.*?(?:-f\b|--force|--delete))|find\s.*?-delete|rmtree|pkill|killall|drop\s+(?:table|database)|delete\s+from|truncate\s+table)|\b(?:repo|project|database|db|bucket|stack)s?\s+(?:delete|destroy|remove|rm)\b/u
/** A tool, or a button it presses, that deletes, sends or spends. */
const LASTING_TOOL =
  /(?:^|[^a-z\d])(?:delete|destroy|discard|empty|erase|send|pay|buy|purchase|checkout|place order|subscribe|upgrade|transfer|call)(?:$|[^a-z\d])/u

/** Whether what a call does can't be taken back: a delete, a send, a payment. */
export const lasting = (tool: string, does: string) =>
  (tool === "Bash" ? LASTING_SHELL : LASTING_TOOL).test(does.toLowerCase()) ||
  (tool !== "Bash" && LASTING_SHELL.test(does.toLowerCase()))

const escaped = (s: string) => s.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`)
const patterns = new Map<string, RegExp>()

/**
 * A trigger's word where it stands as one, plurals and endings included: "ach" isn't in "each", nor
 * "prod" in "product"; "send" is in google_send.
 */
export const wordAt = (word: string) => {
  const had = patterns.get(word)
  if (had !== undefined) {
    return had
  }
  const before = /^[a-z\d]/u.test(word) ? "(?<![a-z\\d])" : ""
  let after = ""
  if (/[a-z]$/u.test(word)) {
    after = "(?:e?s|e?d|ing)?(?![a-z\\d])"
  } else if (/\d$/u.test(word)) {
    after = "(?![a-z\\d])"
  }
  const made = new RegExp(`${before}${escaped(word)}${after}`, "u")
  patterns.set(word, made)
  return made
}

/** Whether `lower` has a trigger's word: the plain search first, as most of them aren't there. */
export const hasWord = (lower: string, word: string) =>
  lower.includes(word) && wordAt(word).test(lower)
