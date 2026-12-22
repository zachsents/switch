// What keeps a delete off the top of a machine: the disk's root, a folder at its top, a home folder
// and the folders directly in it. On Dec 7 an agent's `[ -n "$f" ] && cd "$(mktemp -d)" && …; rm
// -rf "$PWD"` found no file, so the `cd` never ran and the `rm` took the turn's folder, the home
// folder, with it. Three layers: PATH stand-ins for rm, mv, find, rsync and trash that check each
// target as it expanded at run time (`wipeStandIns`); a PreToolUse hook that reads a command line
// before it runs, for what calls those by their full path past the stand-ins (`wipes`); and, for
// Switch's own code, `removeWithin`, which deletes only below the root a caller meant.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

import { LEADING, SHELLS, simpleCommands } from "./shell.ts"

/** The programs whose targets are checked: each deletes or moves away what it's given. */
export const WIPERS = ["rm", "mv", "find", "rsync", "trash"] as const

/** Top-level folders whose children are each a disk, a home folder or the system's own. */
const MOUNTS = ["/Volumes", "/Users", "/home", "/private", "/System/Volumes"]

const isDir = (p: string) => {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

const real = (at: string) => {
  try {
    return realpathSync(at)
  } catch {
    return null
  }
}

/** `p` absolute, with the symlinks above it resolved; its last part too when it's a real folder. */
export const resolved = (p: string, cwd: string = process.cwd()): string => {
  const abs = path.resolve(cwd, p)
  // A symlink's own name is what rm takes, unless a trailing slash follows it.
  if (p.endsWith("/") || isDir(abs)) {
    return real(abs) ?? abs
  }
  const dir = real(path.dirname(abs))
  return dir === null ? abs : path.join(dir, path.basename(abs))
}

const within = (parent: string, child: string) => {
  const rel = path.relative(parent, child)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}

const realHome = (home: string) => {
  try {
    return realpathSync(home)
  } catch {
    return home
  }
}

/**
 * Why `target` (resolved) must never be deleted or moved away, or null: the disk's root, a folder
 * that holds the home folder, a folder at the top of the disk, a disk or home folder under
 * `/Volumes`, `/Users` and the like, or a folder directly in the home folder. A path in `allow` is
 * let through.
 */
export const kept = (
  target: string,
  home: string = homedir(),
  allow: readonly string[] = [],
): string | null => {
  if (target === "" || allow.includes(target)) {
    return null
  }
  const homes = [...new Set([path.resolve(home), realHome(home)])]
  if (target === "/") {
    return "/, the whole disk"
  }
  if (homes.includes(target)) {
    return `${target}, the home folder`
  }
  if (homes.some((h) => within(target, h))) {
    return `${target}, which holds the home folder`
  }
  if (path.dirname(target) === "/") {
    return `${target}, a folder at the top of the disk`
  }
  if (MOUNTS.includes(path.dirname(target))) {
    return `${target}, a disk or a home folder`
  }
  if (homes.some((h) => path.dirname(target) === h) && isDir(target)) {
    return `${target}, a folder directly in the home folder`
  }
  return null
}

/** The paths an allow file lets through, one per line. */
export const allowed = (file: string | undefined): readonly string[] => {
  if (file === undefined || !existsSync(file)) {
    return []
  }
  return readFileSync(file, "utf-8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("/"))
    .map((l) => resolved(l))
}

/** `target` as it resolves, when it may be deleted (see `removeWithin`); throws when it may not. */
const removable = (root: string, target: string, home: string) => {
  const r = resolved(root)
  const t = resolved(target)
  if (!within(r, t)) {
    throw new Error(`Refused to delete ${t}: it isn't inside ${r}`)
  }
  const why = kept(t, home)
  if (why !== null) {
    throw new Error(`Refused to delete ${why}`)
  }
  return t
}

/**
 * Deletes `target` only when it lies below `root`, never at it or above, and neither is a folder
 * `kept` protects: a path made from an empty or wrong part (`path.join(root, "")`, a dirname of
 * `""`) throws instead of deleting what holds it.
 */
export const removeWithin = (root: string, target: string, home: string = homedir()): void => {
  rmSync(removable(root, target, home), { recursive: true, force: true })
}

/** `removeWithin` with the thread free while it deletes: for a folder that may hold thousands more. */
export const removingWithin = async (
  root: string,
  target: string,
  home: string = homedir(),
): Promise<void> => {
  await rm(removable(root, target, home), { recursive: true, force: true })
}

/** Why a delete was refused, and what to do instead. */
export const wipeRefusal = (program: string, why: string, allowFile?: string): string =>
  `Refused: ${program} would delete or move away ${why}. A delete's target must be deeper than that; an empty variable, a failed cd before \`rm -rf "$PWD"\` or a stray \`~\` makes it this. Fix the command (delete what's inside it by name, a mktemp folder by the variable holding it, checked set: \`rm -rf "\${d:?}"\`).${allowFile === undefined ? "" : ` Only when the user asked for exactly this folder to go, add its path to ${allowFile}.`}`

const shq = (text: string) => `'${text.replaceAll("'", "'\\''")}'`

/**
 * Writes PATH stand-ins into `dir` for rm, mv, find, rsync and trash: each resolves its targets as
 * they expanded and refuses when one is what `kept` protects (an rm's operands, an mv's sources, a
 * find's starting points when it deletes with no name to match, an rsync's destination when it
 * deletes, trash's operands), then runs the real program past `dir` on PATH. Paths in `allowFile`
 * are let through. Returns `dir`.
 */
export const wipeStandIns = (dir: string, allowFile: string): string => {
  mkdirSync(dir, { recursive: true })
  const said = wipeRefusal("$name", "$why", allowFile)
  const script = `#!/bin/sh
# Put first on PATH: refuses a delete or move away of /, a folder at the top of the disk, a disk, the
# home folder, what holds it, or a folder directly in it, however the target was spelled.
name=\${0##*/}
here=${shq(dir)}
allow=${shq(allowFile)}
unset CDPATH
real() {
  p=$1
  case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
  slash=
  case "$p" in */) slash=1 ;; esac
  while [ "$p" != / ] && [ "\${p%/}" != "$p" ]; do p=\${p%/}; done
  if [ -d "$p" ] && { [ -n "$slash" ] || [ ! -L "$p" ]; }; then
    (cd -P -- "$p" 2>/dev/null && pwd -P) || printf '%s\\n' "$p"
  else
    d=\${p%/*}
    [ -n "$d" ] || d=/
    b=\${p##*/}
    d=$(cd -P -- "$d" 2>/dev/null && pwd -P) || d=\${p%/*}
    case "$d" in /) printf '/%s\\n' "$b" ;; *) printf '%s/%s\\n' "$d" "$b" ;; esac
  fi
}
homes="$HOME"
h=$(cd -P -- "$HOME" 2>/dev/null && pwd -P) && homes="$homes
$h"
kept() {
  t=$(real "$1")
  [ -n "$1" ] || return 1
  if [ -f "$allow" ]; then
    while IFS= read -r line; do
      case "$line" in /*) [ "$(real "$line")" = "$t" ] && return 1 ;; esac
    done < "$allow"
  fi
  if [ "$t" = / ]; then why="/, the whole disk"; return 0; fi
  parent=\${t%/*}
  [ -n "$parent" ] || parent=/
  old=$IFS
  IFS='
'
  for h in $homes; do
    h=\${h%/}
    if [ "$t" = "$h" ]; then IFS=$old; why="$t, the home folder"; return 0; fi
    case "$h/" in "$t"/*) IFS=$old; why="$t, which holds the home folder"; return 0 ;; esac
    if [ "$parent" = "$h" ] && [ -d "$t" ] && [ ! -L "$t" ]; then IFS=$old; why="$t, a folder directly in the home folder"; return 0; fi
  done
  IFS=$old
  if [ "$parent" = / ]; then why="$t, a folder at the top of the disk"; return 0; fi
  case "$parent" in ${MOUNTS.join("|")}) why="$t, a disk or a home folder"; return 0 ;; esac
  return 1
}
refuse() {
  echo "${said.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("`", "\\`").replaceAll("$", "\\$").replaceAll("\\$name", "$name").replaceAll("\\$why", "$why")}" >&2
  exit 1
}
case "$name" in
  rm|trash)
    ended=
    for a in "$@"; do
      if [ -z "$ended" ]; then
        case "$a" in --) ended=1; continue ;; -?*) continue ;; esac
      fi
      if kept "$a"; then refuse; fi
    done ;;
  mv)
    ended=
    n=0
    for a in "$@"; do
      if [ -z "$ended" ]; then case "$a" in --) ended=1; continue ;; -?*) continue ;; esac; fi
      n=$((n + 1))
    done
    i=0
    ended=
    for a in "$@"; do
      if [ -z "$ended" ]; then case "$a" in --) ended=1; continue ;; -?*) continue ;; esac; fi
      i=$((i + 1))
      if [ "$i" -lt "$n" ] && kept "$a"; then refuse; fi
    done ;;
  find)
    deletes=
    names=
    for a in "$@"; do
      case "$a" in
        -delete) deletes=1 ;;
        -name|-iname|-path|-ipath|-wholename|-iwholename|-regex|-iregex) names=1 ;;
      esac
    done
    if [ -n "$deletes" ] && [ -z "$names" ]; then
      roots=0
      for a in "$@"; do
        case "$a" in -H|-L|-P|-E|-X|-d|-s|-x) continue ;; -*|\\(|!) break ;; esac
        roots=1
        if kept "$a"; then refuse; fi
      done
      if [ "$roots" = 0 ] && kept .; then refuse; fi
    fi ;;
  rsync)
    deletes=
    last=
    for a in "$@"; do
      case "$a" in --delete*|--remove-source-files) deletes=1 ;; -*) ;; *) last=$a ;; esac
    done
    if [ -n "$deletes" ] && [ -n "$last" ]; then
      case "$last" in *:*) ;; *) if kept "$last"; then refuse; fi ;; esac
    fi ;;
esac
PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF "$here" | paste -sd: -)
export PATH
if ! command -v "$name" > /dev/null 2>&1; then
  echo "$name: command not found" >&2
  exit 127
fi
exec "$name" "$@"
`
  for (const name of WIPERS) {
    const file = path.join(dir, name)
    if (!existsSync(file) || readFileSync(file, "utf-8") !== script) {
      const partial = path.join(dir, `.${name}.new`)
      writeFileSync(partial, script)
      chmodSync(partial, 0o755)
      renameSync(partial, file)
    }
  }
  return dir
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * A word as the shell would expand it, or null when that can't be known here: a variable the line
 * sets from what runs (`f=$(…)`, `for f in`, `read f`), a command's output, a positional parameter.
 * One it never sets and the environment doesn't have stands for nothing, as in the shell.
 */
const expandWord = (
  word: string,
  vars: ReadonlyMap<string, string | null>,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
): string | null => {
  let w = word
  if (w === "~" || w.startsWith("~/")) {
    w = home + w.slice(1)
  }
  let unknown = false
  const out = w.replaceAll(
    /\$\{(?<braced>[A-Za-z_][A-Za-z0-9_]*)(?<rest>[^}]*)\}|\$(?<bare>[A-Za-z_][A-Za-z0-9_]*)|\$(?<other>[0-9@*#?$!(-]?)/gu,
    (_all, braced: string | undefined, rest: string | undefined, bare: string | undefined) => {
      const name = braced ?? bare
      if (name === undefined || (rest !== undefined && rest !== "")) {
        unknown = true
        return ""
      }
      if (vars.has(name)) {
        const v = vars.get(name)
        if (v === null || v === undefined) {
          unknown = true
          return ""
        }
        return v
      }
      return env[name] ?? ""
    },
  )
  return unknown ? null : out
}

/** The names a line sets from what it runs: never known before it runs. */
const setAtRunTime = (line: string) => {
  const names = new Set<string>()
  for (const m of line.matchAll(/\bfor\s+(?<name>[A-Za-z_][A-Za-z0-9_]*)\s+in\b/gu)) {
    names.add(m.groups?.name ?? "")
  }
  for (const m of line.matchAll(/\b(?:read|getopts|select)\b(?<rest>[^;&|\n]*)/gu)) {
    for (const w of (m.groups?.rest ?? "").split(/\s+/u)) {
      if (NAME.test(w)) {
        names.add(w)
      }
    }
  }
  return names
}

/** A wiper's targets among its arguments, as `wipeStandIns` reads them. */
const targetsOf = (program: string, args: readonly string[]): readonly string[] => {
  const operands: string[] = []
  let ended = false
  for (const a of args) {
    if (!ended && a === "--") {
      ended = true
    } else if (ended || !a.startsWith("-") || a === "-") {
      operands.push(a)
    }
  }
  if (program === "rm" || program === "trash") {
    return operands
  }
  if (program === "mv") {
    return operands.slice(0, -1)
  }
  if (program === "rsync") {
    const deletes = args.some((a) => a.startsWith("--delete") || a === "--remove-source-files")
    const last = operands.at(-1)
    return deletes && last !== undefined && !last.includes(":") ? [last] : []
  }
  return findRoots(args)
}

const FIND_OPTIONS = new Set(["-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x"])

/** A find's starting points when it deletes with no name to match. */
const findRoots = (args: readonly string[]): readonly string[] => {
  const deletes = args.includes("-delete")
  const names = args.some((a) => /^-(?:i?name|i?path|i?wholename|i?regex)$/u.test(a))
  if (!deletes || names) {
    return []
  }
  const roots: string[] = []
  for (const a of args) {
    if (FIND_OPTIONS.has(a)) {
      continue
    }
    if (a.startsWith("-") || a === "(" || a === "!") {
      break
    }
    roots.push(a)
  }
  return roots.length > 0 ? roots : ["."]
}

/**
 * What a shell command line deletes or moves away that `kept` protects, as a refusal's subject
 * ("rm would …"), or null: its rm, mv, find, rsync and trash read with the variables it sets, into
 * `sh -c` and `eval`, `$PWD` and relative paths from the folder it starts in. A wiper called by its
 * full path, which the stand-ins can't see, is refused too when a target can't be known before it
 * runs.
 */
export const wipes = (
  command: string,
  options: {
    readonly cwd?: string
    readonly home?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly allow?: readonly string[]
  } = {},
): { readonly program: string; readonly why: string } | null => {
  const home = options.home ?? homedir()
  const cwd = options.cwd ?? home
  const env = { ...(options.env ?? process.env), HOME: home, PWD: cwd }
  return walk(command, cwd, home, env, options.allow ?? [], 0)
}

type Wiped = { readonly program: string; readonly why: string } | null

interface Walk {
  here: string
  env: Record<string, string | undefined>
  readonly home: string
  readonly allow: readonly string[]
  readonly depth: number
  readonly vars: Map<string, string | null>
}

const walk = (
  line: string,
  cwd: string,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  allow: readonly string[],
  depth: number,
): Wiped => {
  const w: Walk = { here: cwd, env: { ...env }, home, allow, depth, vars: new Map() }
  for (const name of setAtRunTime(line)) {
    w.vars.set(name, null)
  }
  for (const all of simpleCommands(line)) {
    const found = one(all, w)
    if (found !== null) {
      return found
    }
  }
  return null
}

/** Where a command's own words start, past its assignments (taken into `vars`) and leading words. */
const commandAt = (all: readonly string[], w: Walk) => {
  let at = 0
  for (; at < all.length; at += 1) {
    const word = all[at] ?? ""
    const eq = word.indexOf("=")
    const name = eq > 0 ? word.slice(0, eq) : ""
    if (NAME.test(name)) {
      w.vars.set(name, expandWord(word.slice(eq + 1), w.vars, w.env, w.home))
    } else if (!LEADING.has(word) && !word.startsWith("-")) {
      break
    }
  }
  return at
}

/** What one simple command deletes that must stay, following it into `sh -c` and `eval`. */
const one = (all: readonly string[], w: Walk): Wiped => {
  const at = commandAt(all, w)
  const program = all[at] ?? ""
  const args = all.slice(at + 1)
  const short = program.split("/").at(-1) ?? program
  // A `cd` somewhere known moves where relative paths and `$PWD` start; one that can't be known
  // may fail, as on Dec 7, so they stay where they were.
  if (short === "cd" || short === "pushd") {
    const to = args.find((a) => !a.startsWith("-"))
    const there = to === undefined ? w.home : expandWord(to, w.vars, w.env, w.home)
    if (there !== null && there !== "") {
      w.here = resolved(there, w.here)
      w.env.PWD = w.here
    }
    return null
  }
  const deeper = w.depth < 3
  if (SHELLS.has(short) && deeper) {
    const c = args.indexOf("-c")
    const inner = c === -1 ? undefined : args[c + 1]
    return inner === undefined ? null : walk(inner, w.here, w.home, w.env, w.allow, w.depth + 1)
  }
  if (short === "eval" && deeper) {
    return walk(args.join(" "), w.here, w.home, w.env, w.allow, w.depth + 1)
  }
  if (!(WIPERS as readonly string[]).includes(short)) {
    return null
  }
  return wiped(program, short, args, w)
}

/** What a wiper's targets would take that `kept` protects. */
const wiped = (program: string, short: string, args: readonly string[], w: Walk): Wiped => {
  const byPath = program.includes("/")
  for (const target of targetsOf(short, args)) {
    const expanded = expandWord(target, w.vars, w.env, w.home)
    if (expanded === null && byPath) {
      return {
        program,
        why: `${target}, which can't be known before it runs (call ${short} by its name, so its stand-in checks what it expands to)`,
      }
    }
    // `rm ""` deletes nothing; the shell drops an unquoted empty word too.
    const why =
      expanded === null || expanded === ""
        ? null
        : kept(resolved(expanded, w.here), w.home, w.allow)
    if (why !== null) {
      return { program: short, why }
    }
  }
  return null
}
