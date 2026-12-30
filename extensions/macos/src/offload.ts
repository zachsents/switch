// Old outputs moved off this Mac, to a folder on another machine (over ssh) or here: what
// `offload.json` beside the extension's disk.json names. Each entry of a folder it lists (a glob,
// like an analysis tool's results) moves whole once every file in it is `quietDays` old; one with
// any newer file stays, and so does one just brought back. One whose task (its `.sb-work` names it)
// still goes on stays whatever its age, as does one with a file open; one no task is named for waits
// `unmarkedQuietDays`. A move is rsync'd there, then checked: rsync's checksum pass finds nothing
// left to send, and there are as many files and bytes there as here. Its line goes in the manifest
// there, with the command that brings it back, and only then is it removed here, if nothing in it
// changed or opened it meanwhile. Nothing moves while the machine there would drop under `minFreeGb`,
// asked again before each move.
//
// {
//   "to": "user@host:offload/this-mac",   // or a folder: "/Volumes/Spare/offload"
//   "manifest": "offload/manifest.jsonl", // on the same machine; default <to>/manifest.jsonl
//   "folders": ["~/.switch/extensions/analysis/home/*/{results,studies,jobs,out,tmp}"],
//   "quietDays": 14,
//   "unmarkedQuietDays": 14,
//   "minFreeGb": 15,
//   "sessions": { "volume": "/Volumes/Spare" } // old agent sessions' files, to a drive (session-archive.ts)
//   "sessionsWhenShort": { "freeGiB": 25, "days": 7 } // with less than that free, their compressed files kept only so long (sweeps.ts)
// }
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { SessionArchive } from "./session-archive.ts"
import { going } from "./works.ts"
import type { Going } from "./works.ts"

const DAY = 86_400_000
const MINUTE = 60_000

export interface OffloadConfig {
  readonly to: string
  readonly manifest?: string
  readonly folders: readonly string[]
  readonly quietDays?: number
  readonly unmarkedQuietDays?: number
  readonly minFreeGb?: number
  readonly sessions?: SessionArchive
  readonly sessionsWhenShort?: { readonly freeGiB: number; readonly days: number }
}

export interface Offloaded {
  readonly folder: string
  readonly bytes: number
  readonly to: string
}
export interface Offload {
  readonly moved: readonly Offloaded[]
  /** Why what should have moved didn't: one line each. */
  readonly failed: readonly string[]
}

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

const SSH = [
  "ssh",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=4",
]

/** A command's output, error and code; killed past `timeoutMs`. */
const exec = async (argv: readonly string[], timeoutMs: number, input?: string) => {
  const proc = Bun.spawn([...argv], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
  })
  const timer = setTimeout(() => {
    proc.kill("SIGKILL")
  }, timeoutMs)
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  return { out, err: err.trim().split("\n").slice(-3).join(" "), code }
}

/** Where things go: a machine over ssh (`host` set) or a folder here, and how to run a command there. */
const placeOf = (to: string, home: string) => {
  const m = /^([^/:]+):(.*)$/u.exec(to)
  const host = m?.[1]
  const base = (m?.[2] ?? to).replace(/^~\//u, "").replace(/\/+$/u, "")
  return {
    host,
    base,
    /** A path there as rsync takes it. */
    spec: (p: string) => (host === undefined ? p : `${host}:${p}`),
    /** A shell command there, run in its home. */
    sh: async (cmd: string, timeoutMs = 2 * MINUTE, input?: string) =>
      host === undefined
        ? await exec(["sh", "-c", `cd ${q(home)} && ${cmd}`], timeoutMs, input)
        : await exec([...SSH, host, cmd], timeoutMs, input),
    /** How it's named in the manifest. */
    label: (p: string) =>
      host === undefined ? p : `${host.replace(/^.*@/u, "")}:${path.isAbsolute(p) ? p : `~/${p}`}`,
  }
}

interface Walk {
  files: number
  bytes: number
  newest: number
}

/** The task a folder of outputs is for, as the tool that made it marked it (3d-analysis's owner.py). */
const MARK = ".sb-work"
const taskOf = (p: string) => {
  try {
    const work = readFileSync(path.join(p, MARK), "utf-8").trim()
    // A space's conversation always goes on, so it says nothing of whether this is still used.
    return work.startsWith("task-") ? work : null
  } catch {
    return null
  }
}

/** Whether a process has anything in `p` open; true when that can't be told. */
const opened = async (p: string) => {
  const dir = lstatSync(p).isDirectory()
  const { out, code } = await exec(["lsof", "-t", ...(dir ? ["+D", p] : ["--", p])], MINUTE)
  return out.trim() !== "" || code > 128
}

/**
 * Every regular file under `p` (or `p` itself): how many, their bytes and when the newest one was
 * written or put there (a file brought back keeps its old mtime, but not its ctime).
 */
export const walk = (p: string): Walk => {
  const s = lstatSync(p)
  if (s.isSymbolicLink()) {
    return { files: 0, bytes: 0, newest: 0 }
  }
  if (!s.isDirectory()) {
    return { files: 1, bytes: s.size, newest: Math.max(s.mtimeMs, s.ctimeMs) }
  }
  const w = { files: 0, bytes: 0, newest: 0 }
  for (const name of readdirSync(p)) {
    const sub = walk(path.join(p, name))
    w.files += sub.files
    w.bytes += sub.bytes
    w.newest = Math.max(w.newest, sub.newest)
  }
  return w
}

/** What `rsync --list-only` lists: its regular files' count and bytes. */
export const listed = (out: string) => {
  let files = 0
  let bytes = 0
  for (const line of out.split("\n")) {
    const m = /^-\S+\s+([\d,.]+)\s/u.exec(line)
    if (m?.[1] !== undefined) {
      files += 1
      bytes += Number(m[1].replaceAll(/[,.]/gu, ""))
    }
  }
  return { files, bytes }
}

/** Each entry of the folders `globs` match, under `home`. */
const entriesOf = (globs: readonly string[], home: string) => {
  const found = new Set<string>()
  for (const g of globs) {
    const full = g.replace(/^~(?=\/|$)/u, home)
    const parts = (path.isAbsolute(full) ? full : path.join(home, full)).split("/")
    // From the last folder named outright, so the scan doesn't walk the rest of the disk.
    const fixed = parts.findIndex((s) => /[*?[{]/u.test(s))
    const root = (fixed === -1 ? parts : parts.slice(0, fixed)).join("/") || "/"
    const rest = fixed === -1 ? [] : parts.slice(fixed)
    const folders =
      rest.length === 0
        ? [root]
        : [
            ...new Bun.Glob(rest.join("/")).scanSync({
              cwd: root,
              onlyFiles: false,
              absolute: true,
              dot: true,
            }),
          ]
    for (const folder of folders) {
      try {
        if (!lstatSync(folder).isDirectory()) {
          continue
        }
        for (const name of readdirSync(folder)) {
          found.add(path.join(folder, name))
        }
      } catch {
        // Gone meanwhile, or not there.
      }
    }
  }
  return [...found].toSorted()
}

/** The config beside the extension, or null when there's none (or it can't be read). */
export const offloadConfig = (file = path.join(process.cwd(), "offload.json")) => {
  if (!existsSync(file)) {
    return null
  }
  const c = JSON.parse(readFileSync(file, "utf-8")) as OffloadConfig
  if (typeof c.to !== "string" || !Array.isArray(c.folders)) {
    throw new TypeError(`${file} needs "to" and "folders"`)
  }
  return c
}

/**
 * Moves each quiet entry of `config.folders` there (see the top of this file), until `budgetMs`
 * has gone by: the rest wait for the next run.
 */
export const offload = async (
  config: OffloadConfig,
  {
    machine = process.env.SWITCH_MACHINE ?? "mac",
    home = homedir(),
    now = Date.now(),
    budgetMs = 30 * MINUTE,
    goes = going,
  }: { machine?: string; home?: string; now?: number; budgetMs?: number; goes?: Going } = {},
): Promise<Offload> => {
  const place = placeOf(config.to, home)
  const days = config.quietDays ?? 14
  const quiet = now - days * DAY
  const unmarked = now - Math.max(days, config.unmarkedQuietDays ?? 14) * DAY
  const minFree = (config.minFreeGb ?? 15) * 1024 ** 3
  const manifest = config.manifest ?? `${place.base}/manifest.jsonl`
  const moved: Offloaded[] = []
  const failed: string[] = []
  const old = entriesOf(config.folders, home).flatMap((p) => {
    try {
      const w = walk(p)
      const task = taskOf(p)
      const since = task === null ? unmarked : quiet
      return w.files > 0 && w.newest < since && within(home, p) ? [{ p, w, task }] : []
    } catch {
      return []
    }
  })
  const tasks = [...new Set(old.flatMap((x) => x.task ?? []))]
  const live = tasks.length > 0 ? await goes(tasks) : new Set<string>()
  const due = old.filter((x) => x.task === null || (live !== null && !live.has(x.task)))
  if (due.length === 0) {
    return { moved, failed }
  }
  const started = Date.now()
  for (const { p, w, task } of due) {
    if (Date.now() - started > budgetMs) {
      break
    }
    const df = await place.sh(`mkdir -p ${q(place.base)} && df -Pk ${q(place.base)}`)
    const avail = Number(df.out.trim().split("\n").at(-1)?.split(/\s+/u)[3]) * 1024
    if (df.code !== 0 || !Number.isFinite(avail)) {
      failed.push(`${place.label(place.base)} unreachable: ${df.err || df.code}`)
      break
    }
    if (w.bytes > avail - minFree) {
      failed.push(
        `${place.label(place.base)} would drop under ${config.minFreeGb ?? 15} GB free with ${p}`,
      )
      break
    }
    if (!existsSync(p) || (await opened(p))) {
      continue
    }
    const rel = path.relative(home, p)
    const dir = lstatSync(p).isDirectory()
    const fail = (why: string) => {
      failed.push(`${p}: ${why}`)
    }
    // Something there already (brought back and quiet again, or another Mac's) stays: this one
    // goes beside it, named for the day.
    const day = new Date(now).toISOString().slice(0, 10).replaceAll("-", "")
    const named = [`${place.base}/${rel}`, `${place.base}/${rel}.${day}`]
    const there = await place.sh(
      named
        .map((n) => `{ test -e ${q(n)} || test -L ${q(n)}; } && echo there || echo free`)
        .join("; "),
    )
    const taken = there.out.trim().split("\n")
    const dest = named[taken.indexOf("free")]
    if (there.code !== 0 || dest === undefined) {
      fail(there.code === 0 ? `${place.label(named[1] ?? "")} is there already` : there.err)
      continue
    }
    // A folder's contents into `dest/`, a file onto `dest`: rsync's form for a name of its own.
    const from = dir ? `${p}/` : p
    const onto = place.spec(dir ? `${dest}/` : dest)
    const rsh = place.host === undefined ? [] : ["-e", SSH.join(" ")]
    const undo = async (why: string) => {
      fail(why)
      await place.sh(`chmod -R u+w ${q(dest)} 2>/dev/null; rm -rf ${q(dest)}`, 30 * MINUTE)
    }
    const made = await place.sh(`mkdir -p ${q(path.posix.dirname(dest))}`)
    if (made.code !== 0) {
      fail(`making its folder there: ${made.err}`)
      continue
    }
    const copy = await exec(["rsync", "-a", "-s", ...rsh, from, onto], 120 * MINUTE)
    if (copy.code !== 0) {
      await undo(`copy: ${copy.err || copy.code}`)
      continue
    }
    // Nothing left to send by checksum, and as many files and bytes there as here.
    const diff = await exec(
      ["rsync", "-a", "-n", "-c", "-i", "--delete", "-s", ...rsh, from, onto],
      120 * MINUTE,
    )
    const list = await exec(["rsync", "-r", "-s", "--list-only", ...rsh, onto], 30 * MINUTE)
    const got = listed(list.out)
    if (diff.code !== 0 || diff.out.trim() !== "") {
      await undo(`the checksum pass differs: ${diff.out.trim().split("\n")[0] ?? diff.err}`)
      continue
    }
    if (list.code !== 0 || got.files !== w.files || got.bytes !== w.bytes) {
      await undo(`there ${got.files} files, ${got.bytes} bytes; here ${w.files}, ${w.bytes}`)
      continue
    }
    const after = walk(p)
    if (
      (await opened(p)) ||
      after.files !== w.files ||
      after.bytes !== w.bytes ||
      after.newest !== w.newest
    ) {
      // Written to or opened meanwhile: it isn't quiet, so it stays, and so does nothing of it there.
      await place.sh(`chmod -R u+w ${q(dest)} 2>/dev/null; rm -rf ${q(dest)}`, 30 * MINUTE)
      continue
    }
    const line = {
      ts: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
      from: `${machine}:${p}`,
      to: place.label(dest),
      bytes: w.bytes,
      files: w.files,
      verified: "rsync -c dry-run clean + bytes + file count",
      restore: `rsync -a ${q(dir ? `${place.spec(dest)}/` : place.spec(dest))} ${q(dir ? `${p}/` : p)}`,
      reason: `disk upkeep: output untouched ${task === null ? Math.max(days, config.unmarkedQuietDays ?? 14) : days}+ days`,
    }
    const wrote = await place.sh(
      `mkdir -p ${q(path.posix.dirname(manifest))} && cat >> ${q(manifest)}`,
      2 * MINUTE,
      `${JSON.stringify(line)}\n`,
    )
    if (wrote.code !== 0) {
      await undo(`manifest: ${wrote.err || wrote.code}`)
      continue
    }
    // A tool's read-only folders (a mesher's inputs) would refuse the delete inside them.
    await exec(["chmod", "-R", "u+w", p], 10 * MINUTE)
    const gone = await exec(["/usr/sbin/taskpolicy", "-d", "throttle", "rm", "-rf", p], 30 * MINUTE)
    if (gone.code !== 0) {
      fail(`removing it here: ${gone.err}`)
      continue
    }
    moved.push({ folder: p, bytes: w.bytes, to: place.label(dest) })
  }
  return { moved, failed }
}

const within = (home: string, p: string) => {
  const rel = path.relative(home, p)
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)
}
