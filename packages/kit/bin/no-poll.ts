#!/usr/bin/env bun
// No quiet polling. A sense listens to its source's own events (a push channel, a webhook, a
// socket, MQTT, a file watch) whenever the source has them; a loop that looks again every so often
// is only a gap-filler where none exists, sparse, jittered and one at a time.
//
//   no-poll [path…]           (paths default to .)
//   no-poll --table [path…]   every clock loop, marked or not, one per line (tab-separated: file,
//                             line, what, kind, reason; kind UNMARKED for one that fails), exit 0
//
// It flags, in TypeScript and Python: setInterval; Effect's Schedule.spaced, fixed, cron and
// windowed outside a retry; Effect.forever around a sleep; a setTimeout that re-arms its own
// function; and a sleep inside an unbounded loop (while true, for (;;), while not stopped,
// while not event.wait(n)), or threading.Timer. A loop bounded by a count (a retry, pacing a list)
// passes. Each flagged line passes once a comment on it, or the comment block right above it, says
// why it stays:
//
//   // gap-filler: <the source and why it has no event to listen to>
//   // periodic: <why the work itself is on a clock, not a look for changes> (a heartbeat, a
//   //           sample of CPU, a scheduled backup)
//   // timer: <the known moment it sleeps until> (an event's start, a channel's expiry), woken
//   //        early by the events that move it
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { parseSync, visitorKeys } from "oxc-parser"

interface Node {
  readonly type: string
  readonly start: number
  readonly end: number
}
interface Hit {
  readonly at: number
  readonly what: string
}

const SKIP =
  /(?:^|\/)(?:node_modules|dist|build|\.git|\.hutch|\.venv|venv|tests?|__tests__|fixtures)\/|\.(?:test|spec|d)\.tsx?$|(?:^|\/)test_[^/]*\.py$/u
const CODE = /\.(?:tsx?|mts|py)$/u
const MARK = /(?:\/\/|#|\*)\s*(?:gap-filler|periodic|timer):\s*\S.{7,}/u
const SLEEPY = /^(?:sleep|delay|wait|pause|nap|snooze)$/iu
const NOT_SLEEP = /^(?:ws|socket|child|proc|process)\b/u

const files = (root: string): string[] => {
  if (statSync(root).isFile()) {
    return CODE.test(root) ? [root] : []
  }
  return readdirSync(root).flatMap((name) => {
    const p = path.join(root, name)
    return SKIP.test(`${p}/`) || SKIP.test(p) ? [] : files(p)
  })
}

const isNode = (v: unknown): v is Node =>
  typeof v === "object" && v !== null && typeof Reflect.get(v, "type") === "string"
const field = (n: Node, key: string): unknown => Reflect.get(n, key)
const child = (n: Node, key: string): Node | null => {
  const v = field(n, key)
  return isNode(v) ? v : null
}
const nodes = (n: Node, key: string): Node[] => {
  const v: unknown = field(n, key)
  return Array.isArray(v) ? v.filter(isNode) : []
}
const nameOf = (n: Node | null): string => {
  if (n === null) {
    return ""
  }
  if (n.type === "Identifier") {
    return String(field(n, "name"))
  }
  if (n.type === "MemberExpression") {
    return `${nameOf(child(n, "object"))}.${nameOf(child(n, "property"))}`
  }
  return ""
}
const last = (dotted: string) => dotted.slice(dotted.lastIndexOf(".") + 1)
const calleeOf = (n: Node) => nameOf(child(n, "callee"))

const walk = (node: Node, up: readonly Node[], visit: (n: Node, up: readonly Node[]) => void) => {
  visit(node, up)
  const inner = [...up, node]
  for (const key of visitorKeys[node.type] ?? []) {
    const v: unknown = field(node, key)
    for (const item of Array.isArray(v) ? v : [v]) {
      if (isNode(item)) {
        walk(item, inner, visit)
      }
    }
  }
}
const some = (root: Node, test: (n: Node) => boolean) => {
  let found = false
  walk(root, [], (m) => {
    found ||= test(m)
  })
  return found
}

const FUNCTION = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"])
const LOOP = new Set(["WhileStatement", "DoWhileStatement", "ForStatement"])

/** A call that waits a while: sleep(…), Bun.sleep, Effect.sleep, new Promise(r => setTimeout(r, n)). */
const sleeps = (n: Node): boolean => {
  if (n.type === "CallExpression") {
    const callee = calleeOf(n)
    return SLEEPY.test(last(callee)) && !NOT_SLEEP.test(callee)
  }
  return (
    n.type === "NewExpression" &&
    calleeOf(n) === "Promise" &&
    some(n, (m) => m.type === "CallExpression" && calleeOf(m) === "setTimeout")
  )
}

/** A loop's test that only a count or a deadline ends: a retry or pacing, not a watch. */
const bounded = (test: Node | null): boolean => {
  if (test === null) {
    return false
  }
  if (test.type === "BinaryExpression") {
    return ["<", "<=", ">", ">="].includes(String(field(test, "operator")))
  }
  if (test.type === "LogicalExpression") {
    const l = bounded(child(test, "left"))
    const r = bounded(child(test, "right"))
    return field(test, "operator") === "&&" ? l || r : l && r
  }
  return false
}

/** The name a function goes by: its own, or the variable it's assigned to. */
const ownName = (up: readonly Node[]): string => {
  const i = up.findLastIndex((u) => FUNCTION.has(u.type))
  const fn = up[i]
  if (fn === undefined) {
    return ""
  }
  const own = nameOf(child(fn, "id"))
  const holder = up[i - 1]
  if (own !== "" || holder?.type !== "VariableDeclarator") {
    return own
  }
  return nameOf(child(holder, "id"))
}

/** A setTimeout that arms its own function again: an interval by another name. */
const rearms = (n: Node, up: readonly Node[]): boolean => {
  const own = ownName(up)
  const first = nodes(n, "arguments")[0] ?? null
  if (own === "" || first === null) {
    return false
  }
  return (
    nameOf(first) === own ||
    (FUNCTION.has(first.type) &&
      some(first, (m) => m.type === "CallExpression" && calleeOf(m) === own))
  )
}

/** The nearest loop around a sleep, in the same function, when nothing but a stop ends it. */
const unboundedLoop = (up: readonly Node[]): Node | null => {
  for (const u of up.toReversed()) {
    if (FUNCTION.has(u.type)) {
      return null
    }
    if (LOOP.has(u.type)) {
      return bounded(child(u, "test")) ? null : u
    }
  }
  return null
}

const scheduled = (callee: string, up: readonly Node[]) =>
  /^Schedule\.(?:spaced|fixed|cron|windowed)$/u.test(callee) &&
  !up.some((u) => u.type === "CallExpression" && /retry/iu.test(last(calleeOf(u))))

const look = (n: Node, up: readonly Node[]): Hit | null => {
  const callee = calleeOf(n)
  if (last(callee) === "setInterval") {
    return { at: n.start, what: "setInterval" }
  }
  if (scheduled(callee, up)) {
    return { at: n.start, what: callee }
  }
  if (callee === "Effect.forever") {
    return some(n, (m) => m.type === "CallExpression" && sleeps(m))
      ? { at: n.start, what: "Effect.forever around a sleep" }
      : null
  }
  if (callee === "setTimeout") {
    return rearms(n, up) ? { at: n.start, what: `setTimeout re-arming ${ownName(up)}` } : null
  }
  const loop = sleeps(n) ? unboundedLoop(up) : null
  return loop === null
    ? null
    : { at: loop.start, what: `${callee === "" ? "a sleep" : callee} in an unbounded loop` }
}

const typescript = (file: string, source: string): Hit[] => {
  const { program } = parseSync(file, source, { lang: file.endsWith("x") ? "tsx" : "ts" })
  const out: Hit[] = []
  walk(program, [], (n, up) => {
    const hit = n.type === "CallExpression" || n.type === "NewExpression" ? look(n, up) : null
    if (hit !== null) {
      out.push(hit)
    }
  })
  return out.map((o) => ({ at: source.slice(0, o.at).split("\n").length, what: o.what }))
}

const TRIPLE = new Set(['"""', "'''"])

/** Python's lines, with what's inside a triple-quoted string blanked (a docstring's example). */
const code = (source: string): string[] => {
  let open: string | null = null
  return source.split("\n").map((line) => {
    let out = ""
    let i = 0
    while (i < line.length) {
      const q = line.slice(i, i + 3)
      if (open === null && TRIPLE.has(q)) {
        open = q
        i += 3
      } else if (open !== null && q === open) {
        open = null
        i += 3
      } else {
        out += open === null ? line.charAt(i) : " "
        i += 1
      }
    }
    return out
  })
}

const PY_SLEEP =
  /\b(?:time\.sleep|asyncio\.sleep|sleep)\s*\(|\.wait\s*\(\s*(?:timeout\s*=\s*)?[\w.]+/u
const PY_UNBOUNDED = /^\s*while\s+(?:True|1|not\s+[\w.]+(?:\(\s*[\w.]*\s*\))?|[\w.]+(?:\(\))?)\s*:/u
const PY_WAIT_LOOP = /^\s*while\s+not\s+[\w.]+\.wait\(\s*[\w.]+\s*\)\s*:/u
const PY_TIMER = /\bthreading\.Timer\s*\(|\bsched\.scheduler\s*\(/u
const PY_DEF = /^\s*(?:async\s+)?def\s/u
const indent = (l: string) => l.length - l.trimStart().length

/** Whether the loop opened on line `i` sleeps in its own body. */
const pySleeps = (lines: readonly string[], i: number): boolean => {
  const depth = indent(lines[i] ?? "")
  for (const l of lines.slice(i + 1)) {
    if (l.trim() === "" || l.trimStart().startsWith("#")) {
      continue
    }
    if (indent(l) <= depth || PY_DEF.test(l)) {
      return false
    }
    if (PY_SLEEP.test(l)) {
      return true
    }
  }
  return false
}

const python = (source: string): Hit[] => {
  const lines = code(source)
  const out: Hit[] = []
  for (const [i, line] of lines.entries()) {
    if (PY_TIMER.test(line)) {
      out.push({ at: i + 1, what: "a timer" })
    } else if (PY_WAIT_LOOP.test(line)) {
      out.push({ at: i + 1, what: "while not ….wait(n)" })
    } else if (PY_UNBOUNDED.test(line) && pySleeps(lines, i)) {
      out.push({ at: i + 1, what: "a sleep in an unbounded loop" })
    }
  }
  return out
}

const COMMENT = /^\s*(?:\/\/|#|\*|\/\*)/u

/** The line's own comment and the comment block right above it. */
const remarks = (lines: readonly string[], i: number): string => {
  let from = i
  while (from > 0 && COMMENT.test(lines[from - 1] ?? "")) {
    from -= 1
  }
  return lines.slice(from, i + 1).join("\n")
}

const table = process.argv[2] === "--table"
const roots = process.argv.slice(table ? 3 : 2)
const KIND = /(?:\/\/|#|\*)\s*(gap-filler|periodic|timer):\s*([^\n]*)/u
const rows: string[] = []
const found: string[] = []
for (const file of (roots.length > 0 ? roots : ["."]).flatMap(files)) {
  const source = readFileSync(file, "utf-8")
  const lines = source.split("\n")
  const hits = file.endsWith(".py") ? python(source) : typescript(file, source)
  const seen = new Set<number>()
  for (const h of hits) {
    if (seen.has(h.at)) {
      continue
    }
    seen.add(h.at)
    const said = remarks(lines, h.at - 1)
    if (table) {
      const kind = MARK.test(said) ? KIND.exec(said) : null
      rows.push(
        [
          path.relative(".", file),
          h.at,
          h.what,
          kind?.[1] ?? "UNMARKED",
          kind?.[2]?.trim() ?? "",
        ].join("\t"),
      )
    } else if (!MARK.test(said)) {
      found.push(`${path.relative(".", file)}:${h.at}: ${h.what}`)
    }
  }
}
for (const f of table ? rows : found) {
  console.log(f)
}
if (!table && found.length > 0) {
  console.log(
    "A loop that looks again on a clock. Listen to the source's own events instead (a push channel, a webhook, a socket, MQTT, a file watch). Only where it has none, keep the loop sparse, jittered and serialized, and say so in a comment on the line or right above it: `// gap-filler: <why there's no event source>`, `// periodic: <why the work itself is on a clock>` for a heartbeat, a sample or a schedule, or `// timer: <the known moment it sleeps until>`.",
  )
  process.exit(1)
}
