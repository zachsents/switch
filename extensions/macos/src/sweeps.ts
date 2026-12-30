// What clears the disk, ported from Switchboard's sb-macos (caches.rs). A build folder is only a
// cache: the next build there makes it again. Build folders are found by what's in them (Cargo's
// record of rustc, Xcode's info.plist) or, in a git worktree, by being a build output git ignores
// (target, build, dist…); a piece of work is a linked worktree, and what each holds is counted
// against its 8 GB budget. `make_room` clears tool caches, then build folders nothing built in for
// half an hour, nothing works in and nothing is served from, oldest first, toward the room asked for; `tidyLeftovers`
// clears what finished work left in the temp folders and in ~/scratch, and the disk's upkeep
// (upkeep.ts) runs both by itself.
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs"
import type { Dirent } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"

import { free, GB, inTurn, run, sizes, trimCaches } from "./disk.ts"
import type { Trimmed } from "./disk.ts"
import { going, resumable } from "./works.ts"
import type { Going, Resumable } from "./works.ts"

const MINUTE = 60_000
/** Free space make_room stops at by default. */
const ENOUGH = 40 * GB
/** A tool cache under this isn't worth make_room's trim. */
const FLOOR = GB
/** Nothing built in a build folder for this long before make_room takes it. */
const IDLE = 30 * MINUTE
/** A build folder under this isn't worth a rebuild: make_room leaves it. */
const SWEEP_LEAST = 0.05 * GB
/** What one piece of work's build folders may hold before its turns should clear them. */
export const BUDGET = 8 * GB
const DEPTH = 6
const TEMP_DEPTH = 3
/** The home folder's folders macOS guards: reading them can prompt, or hang. */
const GUARDED = new Set([
  "Library",
  "Desktop",
  "Documents",
  "Downloads",
  "Movies",
  "Music",
  "Pictures",
  "Public",
  ".Trash",
])
const SKIP = new Set([".git", "node_modules"])
/** A file in a build folder that keeps it from make_room. */
const KEEPS = [".keep", ".switchboard-keep"]
/** Switch's own state: never cleared. */
const STATE = process.env.SWITCH_DIR ?? path.resolve(process.cwd(), "../..")

const kept = (folder: string) =>
  folder.startsWith(`${STATE}/`) || KEEPS.some((k) => existsSync(path.join(folder, k)))

/** Build outputs by name, counted only where git ignores them. */
const OUTPUTS = new Set([
  "target",
  "build",
  "dist",
  ".build",
  ".next",
  ".turbo",
  "DerivedData",
  ".gradle",
])
const DERIVED_DATA = path.join(homedir(), "Library/Developer/Xcode/DerivedData")

const home = homedir()

const isDir = (e: Dirent) => e.isDirectory() && !e.isSymbolicLink()

const entries = (folder: string) => {
  try {
    return readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Cargo keeps its record of rustc in a build folder it made; Xcode, its info.plist. */
const marked = (folder: string) => {
  if (existsSync(path.join(folder, "Cargo.toml")) || existsSync(path.join(folder, ".git"))) {
    return false
  }
  return existsSync(path.join(folder, ".rustc_info.json")) || xcodeBuilt(folder)
}

/** Xcode's build folder names the project it builds in its info.plist. */
const xcodeBuilt = (folder: string) => {
  const info = path.join(folder, "info.plist")
  if (!existsSync(path.join(folder, "Build")) || !existsSync(info)) {
    return false
  }
  try {
    return statSync(info).size < 64 * 1024 && readFileSync(info, "latin1").includes("WorkspacePath")
  } catch {
    return false
  }
}

/** Whether git ignores `folder` in its repository: a build output, not source. */
const ignored = async (folder: string) => {
  const done = await run(["git", "-C", path.dirname(folder), "check-ignore", "-q", folder], 10_000)
  return done.code === 0
}

interface Found {
  /** Build folders by marker, anywhere. */
  readonly marked: string[]
  /** Linked worktrees: each piece of work. */
  readonly worktrees: string[]
}

/** Walks `root` `depth` down for build folders and worktrees, past what macOS guards and caches. */
const walk = (root: string, depth: number, found: Found) => {
  const folders: [string, number][] = [[root, 0]]
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const [folder, level] = next
    if (folder !== root) {
      if (marked(folder)) {
        found.marked.push(folder)
        continue
      }
      if (existsSync(path.join(folder, "CACHEDIR.TAG"))) {
        continue
      }
    }
    const git = path.join(folder, ".git")
    if (existsSync(git) && statSync(git).isFile()) {
      found.worktrees.push(folder)
    }
    if (level === depth) {
      continue
    }
    for (const e of entries(folder)) {
      const guarded = folder === home && GUARDED.has(e.name)
      if (isDir(e) && !guarded && !SKIP.has(e.name)) {
        folders.push([path.join(folder, e.name), level + 1])
      }
    }
  }
}

const temps = () => [
  ...new Set([tmpdir(), "/tmp"].filter((p) => existsSync(p)).map((p) => realpathSync(p))),
]

/** A worktree's build folders: marked ones, and the outputs git ignores, three levels in. */
const buildsIn = async (worktree: string) => {
  const out: string[] = []
  const outputs: string[] = []
  const folders: [string, number][] = [[worktree, 0]]
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const [folder, level] = next
    for (const e of entries(folder)) {
      const p = path.join(folder, e.name)
      if (!isDir(e) || SKIP.has(e.name)) {
        continue
      }
      if (marked(p)) {
        out.push(p)
      } else if (OUTPUTS.has(e.name)) {
        outputs.push(p)
      } else if (level < 2 && !existsSync(path.join(p, ".git"))) {
        folders.push([p, level + 1])
      }
    }
  }
  const checked = await Promise.all(outputs.map(async (p) => ((await ignored(p)) ? [p] : [])))
  out.push(...checked.flat())
  return out
}

export interface Work {
  readonly worktree: string
  readonly folders: readonly string[]
}

export interface Scan {
  /** Every build folder: marked anywhere, and each worktree's. */
  readonly folders: readonly string[]
  readonly works: readonly Work[]
}

export const scan = async (): Promise<Scan> => {
  const found: Found = { marked: [], worktrees: [] }
  walk(home, DEPTH, found)
  for (const t of temps()) {
    walk(t, TEMP_DEPTH, found)
  }
  for (const e of entries(DERIVED_DATA)) {
    const p = path.join(DERIVED_DATA, e.name)
    if (isDir(e) && marked(p)) {
      found.marked.push(p)
    }
  }
  const works: Work[] = await Promise.all(
    found.worktrees.map(async (w) => ({ worktree: w, folders: await buildsIn(w) })),
  )
  const all = new Set([...found.marked, ...works.flatMap((w) => w.folders)])
  return { folders: [...all].toSorted(), works }
}

/** Where every process works and what it runs from: a folder in one is in use. */
export const inUse = async () => {
  const [cwds, ps] = await Promise.all([
    run(["lsof", "-a", "-d", "cwd", "-Fn"], 30_000),
    run(["ps", "-axww", "-o", "args="]),
  ])
  const places = cwds.out
    .split("\n")
    .filter((l) => l.startsWith("n/"))
    .map((l) => l.slice(1))
  const args = ps.out.split("\n")
  return (folder: string) =>
    places.some((p) => p === folder || p.startsWith(`${folder}/`)) ||
    args.some((a) => a.includes(`${folder}/`) || a.endsWith(folder))
}

/** A run that was killed (its timeout, on a busy Mac) says nothing: what it lists isn't all there is. */
const cutShort = (code: number) => code > 128

/**
 * Whether something is served from a folder: a process listening on a port works in it. A web
 * server works in its repository's root and reads `dist` from there, so its build folders look idle
 * to `inUse`. When the listing is cut short, every folder counts as served.
 */
export const servedFrom = async () => {
  const listening = await run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fp"], 30_000)
  const pids = listening.out
    .split("\n")
    .filter((l) => /^p\d+$/.test(l))
    .map((l) => l.slice(1))
  if (cutShort(listening.code)) {
    return () => true
  }
  if (pids.length === 0) {
    return () => false
  }
  const cwds = await run(["lsof", "-a", "-d", "cwd", "-p", pids.join(","), "-Fn"], 30_000)
  if (cutShort(cwds.code)) {
    return () => true
  }
  const places = cwds.out
    .split("\n")
    .filter((l) => l.startsWith("n/"))
    .map((l) => l.slice(1))
  return (folder: string) => places.some((p) => p === folder || p.startsWith(`${folder}/`))
}

/** Whether anything in it changed in the last `ms`, three levels in, where builds write. */
export const changedWithin = async (folder: string, ms: number) => {
  const minutes = Math.max(1, Math.round(ms / MINUTE))
  const { out } = await run(
    ["find", folder, "-maxdepth", "3", "-mmin", `-${minutes}`, "-print", "-quit"],
    60_000,
  )
  return out.trim() !== ""
}

export interface Swept {
  readonly folder: string
  readonly freed: number
  readonly worktree?: string
}

/**
 * Whether `folder` is too high to sweep, however it was found (a marker at the top of the home
 * folder, a path made wrong): the disk's root, a folder at its top, the home folder, what holds it,
 * or a folder directly in it. Build folders sit deeper.
 */
const tooHigh = (folder: string) => {
  const real = realpathSync(folder)
  const top = realpathSync(home)
  const rel = path.relative(real, top)
  return (
    path.dirname(real) === "/" ||
    path.dirname(real) === top ||
    rel === "" ||
    (!rel.startsWith("..") && !path.isAbsolute(rel))
  )
}

/** Whether an error is something having gone meanwhile: another process deleted it mid-walk. */
export const isGone = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "code" in e &&
  (e.code === "ENOENT" || e.code === "ENOTDIR")

/**
 * Removes `folder`, what it freed. What another process deletes meanwhile (the folder or anything
 * in it, between listing and removing) is simply gone, not a failure; any other error still is.
 */
export const remove = async (
  folder: string,
  rm: (p: string) => void = (p) => rmSync(p, { recursive: true, force: true }),
) => {
  let high = false
  try {
    high = tooHigh(folder)
  } catch (e) {
    // Gone before its turn (realpath's lstat): nothing to remove.
    if (isGone(e)) {
      return 0
    }
    throw e
  }
  if (high) {
    throw new Error(`Refused to sweep ${folder}: it's too high to be a build folder`)
  }
  const before = (await sizes([folder]))(folder)
  for (let tries = 0; tries < 3 && existsSync(folder); tries += 1) {
    try {
      rm(folder)
    } catch (e) {
      if (!isGone(e)) {
        throw e
      }
    }
  }
  const after = existsSync(folder) ? (await sizes([folder]))(folder) : 0
  return Math.max(0, before - after)
}

export interface ByWork {
  readonly worktree: string
  readonly gb: number
  readonly buildFolders: number
  readonly running: boolean
  readonly overBudget: boolean
}

/** What each piece of work's build folders hold, biggest first. */
export const byWork = async (s: Scan): Promise<readonly ByWork[]> => {
  const using = await inUse()
  const measure = await sizes(s.works.flatMap((w) => w.folders))
  return s.works
    .map((w) => {
      const bytes = w.folders.reduce((sum, f) => sum + measure(f), 0)
      return {
        worktree: w.worktree,
        gb: Math.round((bytes / GB) * 10) / 10,
        buildFolders: w.folders.filter((f) => existsSync(f)).length,
        running: using(w.worktree),
        overBudget: bytes > BUDGET,
      }
    })
    .filter((w) => w.gb >= 0.05)
    .toSorted((a, b) => b.gb - a.gb)
}

const lastChange = (folder: string) => {
  try {
    return statSync(folder).mtimeMs
  } catch {
    return 0
  }
}

/**
 * Build folders nothing built in for `idle` and nothing works in, oldest first, while short. A
 * worktree something is served from keeps its own, and one under `least` stays.
 */
export const sweepIdle = async (s: Scan, idle: number, enough: number, least = SWEEP_LEAST) => {
  const [using, served] = await Promise.all([inUse(), servedFrom()])
  const out: Swept[] = []
  const oldest = s.folders
    .filter((f) => existsSync(f) && !kept(f))
    .toSorted((a, b) => lastChange(a) - lastChange(b))
  await inTurn(oldest, async (f) => {
    if (free() >= enough) {
      return false
    }
    const worktree = s.works.find((w) => w.folders.includes(f))?.worktree
    const busy = using(f) || (worktree !== undefined && served(worktree))
    if (!busy && (await sizes([f]))(f) >= least && !(await changedWithin(f, idle))) {
      out.push({ folder: f, freed: await remove(f), ...(worktree !== undefined && { worktree }) })
    }
    return true
  })
  return out
}

const HOUR = 60 * MINUTE
/** A temp folder's entry under this isn't worth sweeping. */
const TEMP_LEAST = 0.1 * GB
/** Other tools' live state in a temp folder: never swept, whatever its age. */
const TEMP_STATE = /^(\.|claude-|codex|com\.apple|switch|bun-|node-compile-cache|host-|cc-socks)/
/** A task's folder in ~/scratch. */
const TASK_SCRATCH = /^task-[0-9a-f]{12}$/
/** The task a folder is named for. */
const TASK = /task-[0-9a-f]{12}(?![0-9a-f])/

export interface Tidied {
  readonly folder: string
  readonly freed: number
}

/** Whether anything at any depth in `folder` changed in the last `ms`. */
const changedDeep = async (folder: string, ms: number) => {
  const minutes = Math.max(1, Math.round(ms / MINUTE))
  const { out } = await run(["find", folder, "-mmin", `-${minutes}`, "-print", "-quit"], 120_000)
  return out.trim() !== ""
}

export interface TidyWhere {
  readonly temps?: readonly string[]
  readonly scratch?: string
  /** How long a temp folder's entry must be quiet. */
  readonly tempQuiet?: number
  /** How long a finished task's scratch folder must be quiet. */
  readonly scratchQuiet?: number
  readonly least?: number
  /** Which works still go on (works.ts). */
  readonly going?: Going
}

/**
 * What finished work left behind: entries of the temp folders (this user's, 100 MB or more) and
 * tasks' folders in ~/scratch, once nothing in them changed for a day (three for scratch) and
 * nothing runs in or from them. One named for a task that still goes on (blocked on the user's
 * answer for days, say), or whose state can't be told, stays. Other tools' live state in a temp
 * folder (Claude's, Codex's, macOS's) is never touched.
 */
export const tidyLeftovers = async (where: TidyWhere = {}): Promise<readonly Tidied[]> => {
  const least = where.least ?? TEMP_LEAST
  const tempQuiet = where.tempQuiet ?? 24 * HOUR
  const scratchQuiet = where.scratchQuiet ?? 72 * HOUR
  const mine = process.getuid?.()
  const found: { path: string; quiet: number; least: number }[] = []
  for (const t of where.temps ?? temps()) {
    for (const e of entries(t)) {
      if (!TEMP_STATE.test(e.name) && !e.isSymbolicLink()) {
        found.push({ path: path.join(t, e.name), quiet: tempQuiet, least })
      }
    }
  }
  const scratch = where.scratch ?? path.join(home, "scratch")
  for (const e of entries(scratch)) {
    if (isDir(e) && TASK_SCRATCH.test(e.name)) {
      found.push({ path: path.join(scratch, e.name), quiet: scratchQuiet, least: 0 })
    }
  }
  const mineOnly = found.filter((f) => {
    try {
      return statSync(f.path).uid === mine
    } catch {
      return false
    }
  })
  const measure = await sizes(mineOnly.map((f) => f.path))
  const big = mineOnly.filter((f) => measure(f.path) >= Math.max(f.least, 1))
  const using = big.length > 0 ? await inUse() : () => false
  const taskOf = (p: string) => TASK.exec(path.basename(p))?.[0]
  const tasks = [...new Set(big.flatMap((f) => taskOf(f.path) ?? []))]
  const live = tasks.length > 0 ? await (where.going ?? going)(tasks) : new Set<string>()
  const goesOn = (p: string) => {
    const of = taskOf(p)
    return of !== undefined && (live === null || live.has(of))
  }
  const out: Tidied[] = []
  for (const f of big) {
    if (!goesOn(f.path) && !using(f.path) && !(await changedDeep(f.path, f.quiet))) {
      out.push({ folder: f.path, freed: await remove(f.path) })
    }
  }
  return out
}

export interface Cleared {
  readonly trimmed: readonly Trimmed[]
  readonly swept: readonly Swept[]
}

/** What a clearing freed, by holder, for the outlook. */
export const byHolder = (c: Cleared): Record<string, number> => {
  const out: Record<string, number> = {}
  for (const t of c.trimmed) {
    out[t.name] = (out[t.name] ?? 0) + t.freed
  }
  out["build folders"] = c.swept.reduce((s, x) => s + x.freed, 0)
  return out
}

export const freedOf = (c: Cleared) =>
  c.trimmed.reduce((s, x) => s + x.freed, 0) + c.swept.reduce((s, x) => s + x.freed, 0)

/**
 * `make_room`: tool caches first (a download takes seconds where a build takes minutes), then
 * build folders idle for half an hour, toward `want` free; then the biggest build folders left.
 */
export const makeRoom = async (want: number | undefined) => {
  const target = want ?? ENOUGH
  const before = free()
  const s = await scan()
  const trimmed = free() < target ? await trimCaches(FLOOR, target) : []
  const swept = free() < target ? await sweepIdle(s, IDLE, target) : []
  const cleared: Cleared = { trimmed, swept }
  const after = free()
  const measure = await sizes(s.folders.filter((f) => existsSync(f)))
  const held = s.folders
    .filter((f) => existsSync(f))
    .map((f) => ({ folder: f, gb: Math.round((measure(f) / GB) * 10) / 10 }))
    .filter((h) => h.gb >= 0.1)
    .toSorted((a, b) => b.gb - a.gb)
    .slice(0, 5)
  return { s, cleared, before, after, target, held }
}

/** What a finished piece of work's worktree may hold besides git's files: all of it is made again. */
const REGENERABLE = new Set([
  ...OUTPUTS,
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".DS_Store",
])
/** A worktree must be quiet this long (nothing changed, nothing running in it) before it's tidied. */
const WORKTREE_QUIET = 24 * HOUR
/** A subagent's or a tool's output in a Claude session older than this (days) is compressed. */
const TRANSCRIPT_AGE_DAYS = 1
/**
 * A session's own transcript older than this (days), and no longer run, is compressed. At 3 days,
 * 8 GB of 1-to-4-day-old ones sat on the Mac mini, half of it what compressing them frees.
 */
const SESSION_AGE_DAYS = 1
/** Where a piece of work's worktree lives: nothing else (the user's own checkouts) is ever removed. */
const workRoots = () => {
  const code = path.join(home, "code")
  const codex = path.join(home, ".codex/worktrees")
  return [
    path.join(STATE, "wt"),
    path.join(home, ".switch/wt"),
    path.join(code, "worktrees"),
    code,
    // `<name>-worktrees` folders in ~/code, and Codex's `<id>/<repo>` worktrees.
    ...entries(code)
      .filter((e) => isDir(e) && e.name.endsWith("-worktrees"))
      .map((e) => path.join(code, e.name)),
    ...entries(codex)
      .filter((e) => isDir(e))
      .map((e) => path.join(codex, e.name)),
  ]
}
const isWorkTree = (w: string, roots: readonly string[]) =>
  roots.some(
    (r) =>
      path.dirname(w) === r &&
      (r !== path.join(home, "code") || path.basename(w).startsWith("wt-")),
  )

const git = async (w: string, args: readonly string[], ms = 60_000) =>
  run(["git", "-C", w, ...args], ms)

/** Whether anything in the worktree besides what's made again (and git's own record) changed lately. */
const worktreeChanged = async (w: string, ms: number) => {
  const minutes = Math.max(1, Math.round(ms / MINUTE))
  const { out } = await run(
    [
      "find",
      w,
      "(",
      ...[...REGENERABLE, ".git", ".venv"].flatMap((n, i) =>
        i === 0 ? ["-name", n] : ["-o", "-name", n],
      ),
      ")",
      "-prune",
      "-o",
      "-mmin",
      `-${minutes}`,
      "-print",
      "-quit",
    ],
    120_000,
  )
  if (out.trim() !== "") {
    return true
  }
  const dir = (await git(w, ["rev-parse", "--absolute-git-dir"], 10_000)).out.trim()
  return ["HEAD", "index"].some((f) => Date.now() - lastChange(path.join(dir, f)) < ms)
}

/** Whether the worktree's commit is on a branch the remote has: nothing here is lost by removing it. */
const pushed = async (w: string) => {
  await git(w, ["fetch", "-q", "origin"], 90_000)
  const head = await git(w, ["rev-parse", "--verify", "-q", "HEAD"], 10_000)
  if (head.code !== 0) {
    return false
  }
  const on = await git(w, ["branch", "-r", "--contains", "HEAD"], 30_000)
  return on.code === 0 && on.out.split("\n").some((l) => l.trim() !== "" && !l.includes("->"))
}

/** The names of everything git ignores in the worktree: all must be made again to remove it whole. */
const onlyRegenerable = async (w: string) => {
  const { out, code } = await git(w, ["status", "--porcelain", "--ignored=traditional"], 120_000)
  if (code !== 0) {
    return false
  }
  const lines = out.split("\n").filter((l) => l !== "")
  return lines.every(
    (l) => l.startsWith("!! ") && REGENERABLE.has(path.basename(l.slice(3).replace(/\/+$/, ""))),
  )
}

/** A worktree's node_modules (and build outputs git ignores), the parts made again by an install. */
const regenerableIn = async (w: string) => {
  const found: string[] = []
  const folders: [string, number][] = [[w, 0]]
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const [folder, level] = next
    for (const e of entries(folder)) {
      if (!isDir(e) || e.name === ".git") {
        continue
      }
      const p = path.join(folder, e.name)
      if (e.name === "node_modules") {
        found.push(p)
      } else if (level < 3 && !existsSync(path.join(p, ".git"))) {
        folders.push([p, level + 1])
      }
    }
  }
  const ok = await Promise.all(found.map(async (p) => ((await ignored(p)) ? [p] : [])))
  return [...ok.flat(), ...(await buildsIn(w))]
}

/**
 * What finished tasks' worktrees hold. A worktree of a piece of work (~/.switch/wt, ~/code/worktrees,
 * ~/code/wt-*) that nothing runs in and nothing changed in for a day goes whole when git has
 * nothing to lose in it (clean, no stash, its commit on a branch the remote has, and nothing ignored
 * but what's made again); else its node_modules and build folders go, which an install makes again.
 * Xcode's DerivedData folders quiet for a day go too.
 */
export const tidyWorktrees = async (
  quiet = WORKTREE_QUIET,
  roots: readonly string[] = workRoots(),
): Promise<readonly Tidied[]> => {
  const using = await inUse()
  const out: Tidied[] = []
  const candidates = [...new Set(roots)].flatMap((r) =>
    entries(r)
      .filter((e) => isDir(e) && existsSync(path.join(r, e.name, ".git")))
      .map((e) => path.join(r, e.name))
      .filter((w) => isWorkTree(w, roots) && statSync(path.join(w, ".git")).isFile()),
  )
  for (const w of candidates) {
    if (using(w) || (await worktreeChanged(w, quiet))) {
      continue
    }
    const clean = (await git(w, ["status", "--porcelain"], 120_000)).out.trim() === ""
    const stashed = (await git(w, ["stash", "list"], 10_000)).out.trim() !== ""
    if (clean && !stashed && (await pushed(w)) && (await onlyRegenerable(w))) {
      const freed = (await sizes([w]))(w)
      const gone = await git(w, ["worktree", "remove", w], 300_000)
      if (gone.code === 0 && !existsSync(w)) {
        out.push({ folder: w, freed })
        continue
      }
    }
    for (const f of (await regenerableIn(w)).filter((p) => existsSync(p) && !kept(p))) {
      out.push({ folder: f, freed: await remove(f) })
    }
  }
  for (const e of entries(DERIVED_DATA)) {
    const p = path.join(DERIVED_DATA, e.name)
    if (isDir(e) && !using(p) && !(await changedDeep(p, quiet))) {
      out.push({ folder: p, freed: await remove(p) })
    }
  }
  return out
}

/** Each file with its size, those gone meanwhile left out. */
const sized = (files: readonly string[]) =>
  files.flatMap((f) => {
    try {
      return [{ f, size: statSync(f).size }]
    } catch {
      return []
    }
  })

export const SESSION_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu
/** The session ids on any process's command line; fails when the processes can't be listed. */
export const sessionsRun = async () => {
  const { out, code } = await run(["ps", "-axo", "command="])
  if (code !== 0) {
    throw new Error(`ps can't say which sessions run (${code})`)
  }
  return new Set(out.match(SESSION_ID)?.map((id) => id.toLowerCase()))
}

/** Whether a process holds the file open; true when that can't be told. */
const opened = async (file: string) => {
  const { out, code } = await run(["lsof", "-t", "--", file])
  return out.trim() !== "" || cutShort(code)
}

/** What a compression runs under, so it yields the processor and the disk to everything else. */
export const GENTLY = ["/usr/sbin/taskpolicy", "-d", "throttle", "nice", "-n", "19"]
/** What a compressed session file ends in: `.zst`, or `.gz` from a Mac without zstd. */
const PACKED = ["zst", "gz"] as const
/** `find`'s terms for the compressed session files. */
export const PACKED_FILES = ["(", "-name", "*.zst", "-o", "-name", "*.gz", ")"]

/**
 * How a session file is compressed. Each picture in one is written about three times, megabytes
 * apart, past what gzip looks back over (32 KB): it leaves half of a file where zstd, looking back
 * 128 MB (the most `zstd -d` takes unasked), leaves under a quarter. gzip where there's no zstd.
 */
export const packer = (
  zstd = ["/opt/homebrew/bin/zstd", "/usr/local/bin/zstd"].find((p) => existsSync(p)) ?? "",
) =>
  zstd === ""
    ? { ends: "gz", pack: ["gzip", "-6", "-n", "-k", "-f"], unpack: "gzip" }
    : { ends: "zst", pack: [zstd, "-q", "-T1", "-9", "--long=27", "-k", "-f"], unpack: zstd }

/**
 * Old Claude sessions' files, compressed in place: subagent and tool-result files once untouched for
 * `ageDays`, a session's own transcript once untouched for `sessionAgeDays`. None of a session that's
 * open (its id on a command line, or the file held open) or that a task still going on would resume
 * (works.ts); none at all when that can't be told. A session whose transcript is gone resumes all
 * the same: Switch writes it again from the thread's history (claudeAdapter), and the compressed
 * file keeps every line. An original goes only once that has read back the same, byte for byte.
 * Biggest first, one at a time; returns what it freed, across at most `budgetMs`.
 */
export const compressTranscripts = async (
  root = path.join(STATE, "accounts/claude"),
  ageDays = TRANSCRIPT_AGE_DAYS,
  budgetMs = 10 * MINUTE,
  sessionAgeDays = SESSION_AGE_DAYS,
  held: Resumable = resumable,
  how = packer(),
) => {
  if (!existsSync(root)) {
    return 0
  }
  // In minutes: find rounds a file's age in days down, so `-mtime +1` starts at two.
  const old = async (days: number, ...match: string[]) => {
    const age = `+${Math.round(days * 24 * 60)}`
    const found = await run(
      ["find", root, "-type", "f", ...match, "!", ...PACKED_FILES, "-mmin", age, "-size", "+64k"],
      300_000,
    )
    return found.out.split("\n").filter((f) => f !== "")
  }
  const sides = await old(
    ageDays,
    "(",
    "-path",
    "*/subagents/*",
    "-o",
    "-path",
    "*/tool-results/*",
    ")",
  )
  const transcripts = await old(sessionAgeDays, "-path", "*/projects/*", "-name", "*.jsonl")
  const sessions = transcripts.filter(
    (f) =>
      path.basename(path.dirname(path.dirname(f))) === "projects" &&
      !PACKED.some((ends) => existsSync(`${f}.${ends}`)),
  )
  // The session a file is of: the first id in its path past the login's folder.
  const files = sized([...sides, ...sessions])
    .toSorted((a, b) => b.size - a.size)
    .map((x) => ({ ...x, id: path.relative(root, x.f).match(SESSION_ID)?.[0]?.toLowerCase() }))
  const until = Date.now() + budgetMs
  const kept = files.length === 0 ? null : await held()
  if (kept === null) {
    return 0
  }
  let freed = 0
  for (const { f, size, id } of files) {
    if (Date.now() > until) {
      break
    }
    if (id !== undefined && (kept.has(id) || (await sessionsRun()).has(id))) {
      continue
    }
    const packed = `${f}.${how.ends}`
    const was = existsSync(f) ? statSync(f).mtimeMs : null
    const done = await run([...GENTLY, ...how.pack, f], 10 * MINUTE)
    const same =
      done.code === 0 &&
      (
        await run(
          [...GENTLY, "sh", "-c", '"$1" -dc "$2" | cmp -s - "$3"', "sh", how.unpack, packed, f],
          10 * MINUTE,
        )
      ).code === 0
    // Written to, opened or resumed while it compressed: left as it is, for a later pass.
    const still =
      same &&
      existsSync(f) &&
      statSync(f).size === size &&
      statSync(f).mtimeMs === was &&
      !(await opened(f)) &&
      (id === undefined || !(await sessionsRun().catch(() => new Set([id]))).has(id))
    if (still) {
      rmSync(f, { force: true })
      freed += Math.max(0, size - statSync(packed).size)
    } else {
      rmSync(packed, { force: true })
    }
  }
  return freed
}

/** A compressed session file untouched this long (days) is deleted: no one reads it again. */
export const COMPRESSED_KEEP_DAYS = 14

/**
 * The compressed Claude session files `compressTranscripts` left that may go, oldest first: those
 * `find` says are old enough (`older`), but for a session a process runs (its id on a command line)
 * and a file a process holds open.
 */
export const droppable = async (root: string, older: readonly string[]) => {
  if (!existsSync(root)) {
    return []
  }
  // Real paths, as lsof names what's open (a temp folder is /private/var's).
  const real = realpathSync(root)
  const found = await run(
    ["find", real, "-type", "f", "-path", "*/projects/*", ...PACKED_FILES, ...older],
    300_000,
  )
  const files = found.out.split("\n").filter((f) => f !== "")
  if (files.length === 0) {
    return []
  }
  const live = await sessionsRun()
  // A failed listing (lsof's code is 1 whenever any process can't be read) still lists the rest;
  // none at all says nothing of what's open, so nothing goes.
  const { out: listed } = await run(["lsof", "-n", "-w", "-F", "n"], 120_000)
  if (listed.trim() === "") {
    return []
  }
  const open = new Set(
    listed
      .split("\n")
      .filter((l) => l.startsWith("n"))
      .map((l) => l.slice(1)),
  )
  return files
    .filter((f) => {
      const ids = path.relative(real, f).match(SESSION_ID) ?? []
      return !open.has(f) && !ids.some((id) => live.has(id.toLowerCase()))
    })
    .flatMap((f) => {
      try {
        const { size, mtimeMs } = statSync(f)
        return [{ f, size, mtimeMs }]
      } catch {
        return []
      }
    })
    .toSorted((a, b) => a.mtimeMs - b.mtimeMs)
}

/** Deletes them in turn until `enough`, told what's freed so far; returns that. */
const drop = (files: Awaited<ReturnType<typeof droppable>>, enough: (freed: number) => boolean) => {
  let freed = 0
  for (const { f, size } of files) {
    if (enough(freed)) {
      break
    }
    try {
      rmSync(f)
      freed += size
    } catch {
      // Gone meanwhile.
    }
  }
  return freed
}

/**
 * Old compressed Claude session files, deleted: those `droppable` untouched for `days`. Nothing reads
 * one again: a session whose transcript is gone starts from a file Switch writes from the thread's
 * history (claudeAdapter), and the brain keeps every turn. Returns what it freed.
 */
export const dropCompressedTranscripts = async (
  root = path.join(STATE, "accounts/claude"),
  days = COMPRESSED_KEEP_DAYS,
) => drop(await droppable(root, ["-mtime", `+${days}`]), () => false)

/** `find`'s terms for a file untouched for `days`, to the minute (`-mtime` rounds a day down). */
export const untouched = (days: number) => ["-mmin", `+${Math.round(days * 24 * 60)}`]

/**
 * The same files sooner, once untouched for `days`, while the disk has under `least` free: the oldest
 * first, and no more than bring it back over. What's freed counts at once: the volume shows it late.
 */
export const dropCompressedWhenShort = async (
  { days, least }: { readonly days: number; readonly least: number },
  root = path.join(STATE, "accounts/claude"),
  room = free,
) => {
  const before = room()
  if (before >= least) {
    return 0
  }
  return drop(
    await droppable(root, untouched(days)),
    (freed) => Math.max(room(), before + freed) >= least,
  )
}

/** What a running task may keep besides build folders (its scratch folder, its analysis outputs) before it's told to prune. */
export const KEEPS_BUDGET = 3 * GB
/** The file naming the work a folder of outputs is for (the analysis extension's render jobs and studies). */
const WORK_MARK = ".sb-work"
/** A work's own scratch folder: ~/scratch/<its id>. */
const SCRATCH = path.join(home, "scratch")
/** Where the analysis extension keeps its jobs and results, each marked with the work that asked. */
const ANALYSIS = path.join(STATE, "extensions/analysis/home")

export interface WorkFolder {
  readonly folder: string
  /** A build folder (made again by the next build), or something it keeps (scratch, outputs). */
  readonly build: boolean
}

/**
 * The folders each running piece of work holds: its own scratch folder (`scratch/<work>`), the
 * scratch folder or worktree any of its processes works in (the worktree's build folders), and the
 * folders marked as its (`.sb-work`). `cwds` is each running work's processes' folders; `marked`,
 * each marked folder's work. Another work's own scratch folder is never counted as this one's.
 */
export const workFolders = (
  cwds: ReadonlyMap<string, readonly string[]>,
  worktrees: readonly Work[],
  marked: ReadonlyMap<string, string>,
  scratch = SCRATCH,
): ReadonlyMap<string, readonly WorkFolder[]> => {
  const out = new Map<string, WorkFolder[]>()
  for (const [work, places] of cwds) {
    const found = new Map<string, boolean>()
    const own = path.join(scratch, work)
    if (existsSync(own)) {
      found.set(own, false)
    }
    for (const place of places) {
      const rel = path.relative(scratch, place)
      const top = rel.split(path.sep)[0] ?? ""
      if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        if (!(TASK_SCRATCH.test(top) && top !== work)) {
          found.set(path.join(scratch, top), false)
        }
        continue
      }
      const tree = worktrees.find((w) => place === w.worktree || place.startsWith(`${w.worktree}/`))
      for (const f of tree?.folders ?? []) {
        found.set(f, true)
      }
    }
    for (const [folder, owner] of marked) {
      if (owner === work) {
        found.set(folder, false)
      }
    }
    if (found.size > 0) {
      out.set(
        work,
        [...found].map(([folder, build]) => ({ folder, build })),
      )
    }
  }
  return out
}

/** Where the user's repositories live: a task working in one is charged only for the big files it made lately. */
const CODE = path.join(home, "code")
/** A file at least this big, made in the last day, in a repository a task works in counts as that task's. */
const FRESH_MIN = 50 * 1024 * 1024

/**
 * The repositories (`~/code/<name>`, not a work's worktree) each running piece of work's processes
 * work in: a task there is charged for the big files made in them in the last day (`freshIn`),
 * never for what the repository held before.
 */
export const reposWorkedIn = (
  cwds: ReadonlyMap<string, readonly string[]>,
  worktrees: readonly Work[],
  code = CODE,
): ReadonlyMap<string, readonly string[]> => {
  const out = new Map<string, string[]>()
  for (const [work, places] of cwds) {
    const repos = new Set<string>()
    for (const place of places) {
      const rel = path.relative(code, place)
      const top = rel.split(path.sep)[0] ?? ""
      const inTree = worktrees.some(
        (w) => place === w.worktree || place.startsWith(`${w.worktree}/`),
      )
      const repo = path.join(code, top)
      if (
        rel !== "" &&
        !rel.startsWith("..") &&
        !path.isAbsolute(rel) &&
        !inTree &&
        existsSync(path.join(repo, ".git"))
      ) {
        repos.add(repo)
      }
    }
    if (repos.size > 0) {
      out.set(work, [...repos])
    }
  }
  return out
}

/** The files at least `FRESH_MIN` made in the last day in a repository, outside git's own and installs. */
export const freshIn = async (repo: string, min = FRESH_MIN) => {
  const { out } = await run(
    [
      "find",
      repo,
      "-xdev",
      "(",
      "-name",
      ".git",
      "-o",
      "-name",
      "node_modules",
      ")",
      "-prune",
      "-o",
      "-type",
      "f",
      "-size",
      `+${Math.floor(min / 1024)}k`,
      "-Btime",
      "-1",
      "-print",
    ],
    120_000,
  )
  return out.split("\n").filter((l) => l.startsWith("/"))
}

/** Each running piece of work (its `SWITCH_WORK`), with the folders its processes work in. */
const runningWorks = async () => {
  const [ps, cwds] = await Promise.all([
    run(["ps", "-axww", "-E", "-o", "pid=,command="]),
    run(["lsof", "-a", "-d", "cwd", "-Fpn"], 30_000),
  ])
  const workOf = new Map<number, string>()
  for (const line of ps.out.split("\n")) {
    const pid = Number(/^\s*(?<pid>\d+)\s/u.exec(line)?.groups?.pid ?? "0")
    const work = /(?:^|\s)SWITCH_WORK=(?<id>[\w:.-]+)/u.exec(line)?.groups?.id
    if (pid > 0 && work !== undefined) {
      workOf.set(pid, work)
    }
  }
  const out = new Map<string, string[]>()
  let pid = 0
  for (const line of cwds.out.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1))
    } else if (line.startsWith("n/")) {
      const work = workOf.get(pid)
      if (work !== undefined) {
        out.set(work, [...(out.get(work) ?? []), line.slice(1)])
      }
    }
  }
  for (const work of workOf.values()) {
    if (!out.has(work)) {
      out.set(work, [])
    }
  }
  return out
}

/** The folders marked with the work they're for, under `root` (a few levels in), and whose. */
const markedFolders = async (root = ANALYSIS) => {
  const out = new Map<string, string>()
  if (!existsSync(root)) {
    return out
  }
  const { out: found } = await run(["find", root, "-maxdepth", "4", "-name", WORK_MARK], 60_000)
  for (const f of found.split("\n").filter((l) => l.endsWith(`/${WORK_MARK}`))) {
    try {
      const work = readFileSync(f, "utf-8").trim()
      if (work !== "") {
        out.set(path.dirname(f), work)
      }
    } catch {
      // Gone meanwhile.
    }
  }
  return out
}

export interface WorkHolds {
  readonly work: string
  /** What its build folders take. */
  readonly builds: number
  /** What it keeps besides: scratch, outputs. */
  readonly keeps: number
  readonly folders: readonly { readonly folder: string; readonly bytes: number }[]
  /** Past `BUDGET` for its build folders or `KEEPS_BUDGET` for the rest. */
  readonly over: boolean
}

/** What each running piece of work holds on this Mac now, biggest first. */
export const workHolds = async (
  s: Scan,
  found?: {
    readonly cwds: ReadonlyMap<string, readonly string[]>
    readonly marked: ReadonlyMap<string, string>
    readonly scratch: string
    readonly code?: string
    readonly freshMin?: number
  },
  budgets = { builds: BUDGET, keeps: KEEPS_BUDGET },
): Promise<readonly WorkHolds[]> => {
  const cwds = found?.cwds ?? (await runningWorks())
  const folders = new Map(
    workFolders(cwds, s.works, found?.marked ?? (await markedFolders()), found?.scratch ?? SCRATCH),
  )
  const repos = reposWorkedIn(cwds, s.works, found?.code ?? CODE)
  const fresh = new Map(
    await Promise.all(
      [...new Set([...repos.values()].flat())].map(
        async (r) => [r, await freshIn(r, found?.freshMin)] as const,
      ),
    ),
  )
  for (const [work, rs] of repos) {
    const files = rs.flatMap((r) => fresh.get(r) ?? []).map((folder) => ({ folder, build: false }))
    if (files.length > 0) {
      folders.set(work, [...(folders.get(work) ?? []), ...files])
    }
  }
  const measure = await sizes([...folders.values()].flat().map((f) => f.folder))
  return [...folders]
    .map(([work, held]) => {
      const sized = held.map((f) => ({ ...f, bytes: measure(f.folder) }))
      const builds = sized.filter((f) => f.build).reduce((n, f) => n + f.bytes, 0)
      const keeps = sized.filter((f) => !f.build).reduce((n, f) => n + f.bytes, 0)
      return {
        work,
        builds,
        keeps,
        folders: sized
          .filter((f) => f.bytes > 0)
          .toSorted((a, b) => b.bytes - a.bytes)
          .map((f) => ({ folder: f.folder, bytes: f.bytes })),
        over: builds > budgets.builds || keeps > budgets.keeps,
      }
    })
    .toSorted((a, b) => b.builds + b.keeps - (a.builds + a.keeps))
}

/** Where the simulators' devices live, each in a folder named by its udid. */
/** Where macOS keeps this user's apps' own copies of themselves, beside the temp folder. */
const appClones = () => path.join(realpathSync(tmpdir()), "../X")
/** An app makes its copy as it starts: one made this soon after belongs to that process. */
const CLONE_MADE = 2 * MINUTE
/** Copies one pass removes at most: each is about 2,000 files. */
const CLONES_A_PASS = 1000

/**
 * Whether a running app made `clone`, by when: a copy's program file is a hard link to the app's
 * own, so no listing of open files says whose it is. Null when the processes can't be listed whole.
 */
const cloneOwned = async () => {
  const ps = await run(["env", "LC_ALL=C", "TZ=UTC", "ps", "-axww", "-o", "lstart=,args="], 30_000)
  if (ps.code !== 0 || ps.out === "") {
    return null
  }
  // "Fri Dec 18 18:10:31 2026     /Applications/…": the time is its first 24 characters, in UTC.
  const running = ps.out
    .split("\n")
    .filter((l) => l.includes(".app/Contents/MacOS/"))
    .map((l) => ({ at: Date.parse(`${l.slice(0, 24)} UTC`), args: l.slice(24) }))
  return (clone: string) => {
    const apps = entries(clone).map((e) => e.name.replace(/\.bundle$/, ""))
    let made = 0
    try {
      made = statSync(clone).birthtimeMs
    } catch {
      return false
    }
    return running.some(
      (r) =>
        apps.some((a) => r.args.includes(`/${a}/Contents/MacOS/`)) &&
        !(made < r.at - 2000 || made > r.at + CLONE_MADE),
    )
  }
}

/**
 * The copies of itself Chrome (and apps built on it) makes at each launch, in
 * `<app>.code_sign_clone`, and removes as it quits: one killed leaves its own until the next
 * restart. A Mac running headless Chromes gathered 9,000 in eight days, 17 million files that every
 * scan of the disk walked. Those older than `quietMs` that no running app made and no process has
 * open go; when what runs or what's open can't be listed whole, all stay. They share their blocks
 * with the app, so what it freed is the disk's own difference, never their size.
 */
export const tidyAppClones = async (
  root = appClones(),
  quietMs = HOUR,
  most = CLONES_A_PASS,
): Promise<readonly Tidied[]> => {
  const old = entries(root)
    .filter((e) => isDir(e) && e.name.endsWith(".code_sign_clone"))
    .flatMap((app) =>
      entries(path.join(root, app.name))
        .filter((e) => isDir(e) && e.name.startsWith("code_sign_clone."))
        .map((e) => path.join(root, app.name, e.name)),
    )
    .filter((p) => {
      const at = lastChange(p)
      return at > 0 && Date.now() - at >= quietMs
    })
    .slice(0, most)
  const before = free()
  for (let i = 0; i < old.length; i += 100) {
    const open = await run(["lsof", "-nP", "-Fn"], 120_000)
    const owned = await cloneOwned()
    if (cutShort(open.code) || open.out === "" || owned === null) {
      break
    }
    const idle = old.slice(i, i + 100).filter((p) => !open.out.includes(`${p}/`) && !owned(p))
    if (idle.length > 0) {
      await run(["rm", "-rf", "--", ...idle], 600_000)
    }
  }
  const gone = old.filter((p) => !existsSync(p)).length
  return gone === 0
    ? []
    : [{ folder: `${gone} leftover app copies in ${root}`, freed: Math.max(0, free() - before) }]
}

const SIMULATOR_DEVICES = path.join(home, "Library/Developer/CoreSimulator/Devices")
/** A simulator device's state in its device.plist: 1 is shut down. */
const SHUT_DOWN = "1"

/**
 * The wallpaper posters' snapshot caches in each shut-down simulator (`scratch/SnapshotCache.cachedb`
 * in every poster version under PRBPosterExtensionDataStore): renders of the lock screen the
 * simulator makes again when it next shows one. Each boot adds a set and nothing removes them: 6 GB
 * in the shared simulator on the Mac mini in December 2026, a third of what it held. The posters
 * themselves (their configurations, which take a first boot's downloads to make) are kept. A
 * device that's booted, or changed state within `quietMs`, is left alone.
 */
export const tidySimulatorSnapshots = async (
  devices = SIMULATOR_DEVICES,
  quietMs = 10 * MINUTE,
): Promise<readonly Tidied[]> => {
  const out: Tidied[] = []
  for (const device of entries(devices).filter((e) => isDir(e))) {
    const folder = path.join(devices, device.name)
    const plist = path.join(folder, "device.plist")
    const changed = existsSync(plist) ? statSync(plist).mtimeMs : Date.now()
    if (Date.now() - changed < quietMs) {
      continue
    }
    const { code, out: state } = await run(["plutil", "-extract", "state", "raw", plist])
    if (code !== 0 || state.trim() !== SHUT_DOWN) {
      continue
    }
    const posters = path.join(
      folder,
      "data/Library/Application Support/PRBPosterExtensionDataStore",
    )
    if (!existsSync(posters)) {
      continue
    }
    const { out: found } = await run(
      [
        "find",
        posters,
        "-type",
        "d",
        "-path",
        "*/versions/*/scratch/SnapshotCache.cachedb",
        "-prune",
      ],
      120_000,
    )
    for (const cache of found
      .split("\n")
      .filter((f) => f.endsWith("/scratch/SnapshotCache.cachedb"))) {
      out.push({ folder: cache, freed: await remove(cache) })
    }
  }
  return out
}

/** Xcode's per-iOS-version symbol folders for devices it has seen: each is extracted again from a device when connected. */
const DEVICE_SUPPORT = ["iOS", "watchOS", "tvOS", "visionOS"].map((p) =>
  path.join(home, "Library/Developer/Xcode", `${p} DeviceSupport`),
)

/**
 * Device-support folders for versions not used in `quietDays` days, keeping the newest `keepNewest` of each
 * kind (a folder holds several GB of symbols that connecting the device makes again). Nothing is
 * touched while Xcode runs.
 */
export const tidyDeviceSupport = async (
  quietDays = 21,
  keepNewest = 1,
  places: readonly string[] = DEVICE_SUPPORT,
): Promise<readonly Tidied[]> => {
  const out: Tidied[] = []
  const { out: procs } = await run(["ps", "-axo", "comm="])
  if (procs.split("\n").some((l) => /\/(Xcode|lldb|debugserver)$|\/Xcode$/.test(l.trim()))) {
    return out
  }
  for (const place of places) {
    const versions = entries(place)
      .filter((e) => isDir(e))
      .map((e) => ({ folder: path.join(place, e.name), at: lastChange(path.join(place, e.name)) }))
      .toSorted((a, b) => b.at - a.at)
      .slice(keepNewest)
      .filter((v) => Date.now() - v.at > quietDays * 24 * HOUR)
    for (const v of versions) {
      out.push({ folder: v.folder, freed: await remove(v.folder) })
    }
  }
  return out
}
