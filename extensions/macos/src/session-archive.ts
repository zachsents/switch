// Old compressed Claude session files (as `compressTranscripts` leaves them) moved to the
// archive drive plugged in here, as the archive extension lays it out: Archive/<mac>/<path under
// home>, a line each in Archive/manifest.jsonl. Nothing reads one again, but they're kept their 14
// days, here or there, counted from when the session last wrote. They go as tars, one or more for
// each login and day: there are thousands, most of them tiny, and a big exFAT drive gives each file
// 128 KB at least. Beside each tar, `.files.jsonl` lists what's in it, each file with its size,
// sha256 and time. A tar is read back off the drive, past the memory's copy, and every file in it
// has the size and sha256 of its original before any original goes. A file stays when its session is
// open or is what a task still going on would resume, or when that can't be told. With the drive not mounted,
// everything stays as it is.
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs"
import type { Stats } from "node:fs"
import { rm } from "node:fs/promises"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { run } from "./disk.ts"
import { COMPRESSED_KEEP_DAYS, GENTLY, PACKED_FILES, SESSION_ID, sessionsRun } from "./sweeps.ts"
import { resumable } from "./works.ts"
import type { Resumable } from "./works.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const GiB = 1024 ** 3
const MiB = 1024 ** 2

/** Where they go: `sessions` in offload.json. */
export interface SessionArchive {
  /** The drive's mount point. */
  readonly volume: string
  /** How long a file is untouched before it goes. */
  readonly quietDays?: number
  /** Nothing goes that would leave the drive under this. */
  readonly minFreeGb?: number
}

export interface ArchivedSessions {
  readonly tars: readonly { readonly tar: string; readonly files: number; readonly bytes: number }[]
  /** What the originals took on this disk. */
  readonly freed: number
  /** Why what should have moved didn't: one line each. */
  readonly failed: readonly string[]
  /** Whether time ran out with some still due. */
  readonly more: boolean
}

/** A tar holds at most this, so a pass cut short loses little. */
const TAR_MOST = 512 * MiB
/** A day's files go before the whole day is old enough only once they're this much together. */
const TAR_EARLY = 64 * MiB
/** Fewer bytes than this aren't worth a tar: they wait for more, or for their 14 days here. */
const TAR_LEAST = MiB
/** One just compressed, or just brought back, stays a while. */
const SETTLED = 6 * HOUR
/** How many files are hashed at a time. */
const HASHED = 200
/** The lock the archive extension takes to write the drive's lists (exFAT can't lock). */
const LOCK = "/tmp/archive-drive.lock"

const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** Whether a drive is mounted at `volume`, rather than a folder left where one was. */
const isMounted = (volume: string) => {
  try {
    return lstatSync(volume).dev !== lstatSync(path.dirname(volume)).dev
  } catch {
    return false
  }
}

const freeOn = (volume: string) => {
  const fs = statfsSync(volume)
  return fs.bavail * fs.bsize
}

interface Member {
  readonly size: number
  readonly sha: string
}

/** A header's text field, up to its first NUL. */
const field = (h: Buffer, from: number, length: number) => {
  const part = h.subarray(from, from + length)
  const end = part.indexOf(0)
  return part.toString("utf-8", 0, end === -1 ? length : end)
}

/** A pax header's records, `<length> <key>=<value>\n` each, the length in bytes and its own counted. */
const paxOf = (data: Buffer) => {
  const found = new Map<string, string>()
  for (let at = 0; at < data.length;) {
    const space = data.indexOf(0x20, at)
    const length = Number(data.toString("latin1", at, space))
    if (space === -1 || !Number.isInteger(length) || length <= 0) {
      throw new Error("a tar header can't be read")
    }
    const record = data.toString("utf-8", space + 1, at + length - 1)
    const eq = record.indexOf("=")
    found.set(record.slice(0, eq), record.slice(eq + 1))
    at += length
  }
  return found
}

/** Every file in a tar as it streams by, with its size and sha256, and the whole tar's own. */
export const readTar = async (stream: AsyncIterable<Uint8Array>) => {
  const members = new Map<string, Member>()
  const whole = new Bun.CryptoHasher("sha256")
  let bytes = 0
  let header = Buffer.alloc(0)
  let pax = new Map<string, string>()
  let now: { name: string; type: string; size: number; left: number; pad: number } | null = null
  let hash = new Bun.CryptoHasher("sha256")
  let extra: Buffer[] = []
  const ended = () => {
    if (now === null) {
      return
    }
    if (now.type === "x") {
      pax = paxOf(Buffer.concat(extra))
    } else if (now.type !== "g") {
      if (now.type === "0") {
        members.set(now.name, { size: now.size, sha: hash.digest("hex") })
      }
      pax = new Map()
    }
    extra = []
    hash = new Bun.CryptoHasher("sha256")
  }
  for await (const chunk of stream) {
    whole.update(chunk)
    bytes += chunk.length
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    while (rest.length > 0) {
      if (now === null) {
        const need = 512 - header.length
        header = Buffer.concat([header, rest.subarray(0, need)])
        rest = rest.subarray(need)
        if (header.length === 512) {
          const h = header
          header = Buffer.alloc(0)
          // Two blocks of zeros end a tar.
          if (h.some((b) => b !== 0)) {
            const said = Number.parseInt(field(h, 124, 12).trim(), 8)
            const size = pax.has("size") ? Number(pax.get("size")) : said
            const type = String.fromCodePoint(h[156] ?? 0).replace("\0", "0")
            const prefix = field(h, 345, 155)
            const name = pax.get("path") ?? (prefix === "" ? "" : `${prefix}/`) + field(h, 0, 100)
            if (!Number.isFinite(size)) {
              throw new TypeError("a tar header can't be read")
            }
            now = { name, type, size, left: size, pad: (512 - (size % 512)) % 512 }
            if (size === 0) {
              ended()
              now = null
            }
          }
        }
      } else if (now.left > 0) {
        const data = rest.subarray(0, now.left)
        if (now.type === "x") {
          extra.push(Buffer.from(data))
        } else {
          hash.update(data)
        }
        now.left -= data.length
        rest = rest.subarray(data.length)
      } else {
        const skipped = Math.min(now.pad, rest.length)
        now.pad -= skipped
        rest = rest.subarray(skipped)
      }
      if (now !== null && now.left === 0 && now.pad === 0) {
        ended()
        now = null
      }
    }
  }
  if (now !== null || header.length > 0) {
    throw new Error("a tar ends early")
  }
  return { members, bytes, sha: whole.digest("hex") }
}

/** A tar as the drive holds it: read past the memory's copy of it (F_NOCACHE). */
const readBack = async (tar: string) => {
  const proc = Bun.spawn([...GENTLY, "dd", `if=${tar}`, "bs=1m", "iflag=direct"], {
    stdout: "pipe",
    stderr: "ignore",
    stdin: "ignore",
  })
  const read = await readTar(proc.stdout)
  if ((await proc.exited) !== 0) {
    throw new Error("it can't be read back")
  }
  return read
}

/** Adds lines to one of the drive's lists, under the lock its other writers take, and flushes it. */
const append = async (list: string, lines: readonly object[]) => {
  const proc = Bun.spawn(["lockf", "-k", LOCK, "sh", "-c", 'cat >> "$1"', "sh", list], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: new TextEncoder().encode(lines.map((l) => `${JSON.stringify(l)}\n`).join("")),
  })
  if ((await proc.exited) !== 0) {
    throw new Error(`${list} can't be written`)
  }
  const f = openSync(list, "r+")
  fsyncSync(f)
  closeSync(f)
}

/** Every file a process holds open; null when that can't be told. */
const openFiles = async () => {
  const { out } = await run(["lsof", "-n", "-w", "-F", "n"], 2 * MINUTE)
  return out.trim() === ""
    ? null
    : new Set(out.split("\n").flatMap((l) => (l.startsWith("n") ? [l.slice(1)] : [])))
}

interface Old {
  readonly rel: string
  readonly file: string
  readonly id: string
  readonly s: Stats
}

const inChunks = <A>(all: readonly A[], n: number) =>
  Array.from({ length: Math.ceil(all.length / n) }, (_, i) => all.slice(i * n, (i + 1) * n))

/** Those of `files` nothing uses: no process runs its session or holds it open, and no task would resume it. */
const quietOf = async (files: readonly Old[], held: ReadonlySet<string>) => {
  const running = await sessionsRun()
  const open = await openFiles()
  return open === null
    ? null
    : files.filter((f) => !held.has(f.id) && !running.has(f.id) && !open.has(f.file))
}

/** Each file's sha256, by its path; throws when one can't be read. */
const hashes = async (files: readonly Old[]) => {
  const found = new Map<string, string>()
  for (const some of inChunks(files, HASHED)) {
    const { out, code } = await run(
      [...GENTLY, "shasum", "-a", "256", "--", ...some.map((f) => f.file)],
      20 * MINUTE,
    )
    for (const line of out.split("\n").filter((l) => l !== "")) {
      found.set(line.slice(66), line.slice(0, 64))
    }
    if (code !== 0 || some.some((f) => !found.has(f.file))) {
      throw new Error("an original can't be read")
    }
  }
  return found
}

const unchanged = (f: Old) => {
  try {
    const s = lstatSync(f.file)
    return s.size === f.s.size && s.mtimeMs === f.s.mtimeMs && s.ino === f.s.ino
  } catch {
    return false
  }
}

/** The tars due: each login's days oldest first, a day's files in tars of `TAR_MOST` at most. */
const due = (files: readonly Old[], quietSince: number, least: number) => {
  const days = new Map<string, Old[]>()
  for (const f of files) {
    const key = `${dayOf(f.s.mtimeMs)}/${f.rel.split("/")[0]}`
    days.set(key, [...(days.get(key) ?? []), f])
  }
  return [...days]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .flatMap(([key, all]) => {
      const [day = "", login = ""] = key.split("/")
      const over = Date.parse(day) + DAY <= quietSince
      const sets: { day: string; login: string; files: Old[]; bytes: number }[] = []
      for (const f of all) {
        const last = sets.at(-1)
        if (last === undefined || last.bytes + f.s.size > TAR_MOST) {
          sets.push({ day, login, files: [f], bytes: f.s.size })
        } else {
          last.files.push(f)
          last.bytes += f.s.size
        }
      }
      return sets.filter((s) => s.bytes >= (over ? least : Math.max(least, TAR_EARLY)))
    })
}

export interface ArchiveWhere {
  readonly root?: string
  readonly home?: string
  readonly machine?: string
  readonly now?: number
  readonly budgetMs?: number
  /** The sessions that tasks would resume; null when that can't be told. */
  readonly held?: Resumable
  readonly mounted?: (volume: string) => boolean
  readonly settled?: number
  readonly least?: number
}

const placesOf = (config: SessionArchive, where: ArchiveWhere) => {
  const home = where.home ?? homedir()
  const root =
    where.root ??
    path.join(process.env.SWITCH_DIR ?? path.resolve(process.cwd(), "../.."), "accounts/claude")
  const machine = where.machine ?? process.env.SWITCH_MACHINE ?? "mac"
  const archive = path.join(config.volume, "Archive")
  return {
    root,
    machine,
    archive,
    there: path.join(archive, machine, path.relative(home, root)),
    manifest: path.join(archive, "manifest.jsonl"),
  }
}

/** The compressed session files old enough to go. */
const oldFiles = async (root: string, now: number, quietDays: number, settled: number) => {
  const found = await run(
    ["find", root, "-type", "f", "-path", "*/projects/*", ...PACKED_FILES, "-print0"],
    5 * MINUTE,
  )
  return found.out.split("\0").flatMap((file): Old[] => {
    const rel = path.relative(root, file)
    const id = rel.match(SESSION_ID)?.[0]?.toLowerCase()
    if (file === "" || id === undefined) {
      return []
    }
    try {
      const s = lstatSync(file)
      return s.mtimeMs <= now - quietDays * DAY && now - s.ctimeMs >= settled
        ? [{ rel, file, id, s }]
        : []
    } catch {
      return []
    }
  })
}

/** Puts `files` in a tar at `tar`, reads it back against each original, and lists them beside it. */
const pack = async (root: string, files: readonly Old[], tar: string) => {
  const partial = `${tar}.partial`
  const list = path.join(tmpdir(), `switch-session-archive-${process.pid}`)
  try {
    const shas = await hashes(files)
    writeFileSync(list, files.map((f) => `${f.rel}\0`).join(""))
    const made = await run(
      [
        ...GENTLY,
        "bash",
        "-c",
        'set -o pipefail; tar -cf - --format pax --no-xattrs --no-mac-metadata --no-acls --no-fflags -C "$1" --null -T "$2" | dd of="$3" bs=1m iflag=fullblock oflag=direct conv=fsync',
        "bash",
        root,
        list,
        partial,
      ],
      60 * MINUTE,
    )
    if (made.code !== 0) {
      throw new Error(`the copy failed (${made.code})`)
    }
    const back = await readBack(partial)
    const wrong = files.find((f) => {
      const m = back.members.get(f.rel)
      return m === undefined || m.size !== f.s.size || m.sha !== shas.get(f.file)
    })
    if (wrong !== undefined || back.members.size !== files.length) {
      throw new Error(`read back, it differs${wrong === undefined ? "" : ` at ${wrong.rel}`}`)
    }
    writeFileSync(
      tar.replace(/\.tar$/u, ".files.jsonl"),
      files
        .map((f) => {
          const sha256 = shas.get(f.file)
          const mtime = Math.floor(f.s.mtimeMs / 1000)
          return `${JSON.stringify({ path: f.rel, bytes: f.s.size, sha256, mtime })}\n`
        })
        .join(""),
    )
    renameSync(partial, tar)
    return back
  } finally {
    rmSync(list, { force: true })
    rmSync(partial, { force: true })
  }
}

/** Where a day's next tar goes: beside any it has already. */
const nextTar = (folder: string, day: string) => {
  mkdirSync(folder, { recursive: true })
  const taken = new Set(readdirSync(folder))
  let name = `sessions-${day}.tar`
  for (let n = 2; taken.has(name); n += 1) {
    name = `sessions-${day}-${n}.tar`
  }
  return path.join(folder, name)
}

/** Moves what's due (see the top of this file), a tar at a time, until `budgetMs` has gone by. */
export const archiveSessions = async (
  config: SessionArchive,
  where: ArchiveWhere = {},
): Promise<ArchivedSessions> => {
  const { root, machine, there, manifest } = placesOf(config, where)
  const { now = Date.now(), budgetMs = 20 * MINUTE, least = TAR_LEAST } = where
  const tars: { tar: string; files: number; bytes: number }[] = []
  const failed: string[] = []
  let freed = 0
  let more = false
  if (!(where.mounted ?? isMounted)(config.volume) || !existsSync(root)) {
    return { tars, freed, failed, more }
  }
  const quietDays = config.quietDays ?? 3
  const minFree = (config.minFreeGb ?? 15) * GiB
  const old = await oldFiles(root, now, quietDays, where.settled ?? SETTLED)
  const sets = due(old, now - quietDays * DAY, least)
  if (sets.length === 0) {
    return { tars, freed, failed, more }
  }
  const held = await (where.held ?? resumable)()
  if (held === null) {
    failed.push("which tasks' session files are still used can't be told")
    return { tars, freed, failed, more }
  }
  const started = Date.now()
  for (const set of sets) {
    if (Date.now() - started > budgetMs) {
      more = true
      break
    }
    const files = await quietOf(set.files, held)
    if (files === null) {
      failed.push("which session files are in use can't be told")
      break
    }
    const bytes = files.reduce((n, f) => n + f.s.size, 0)
    if (bytes < least) {
      continue
    }
    if (freeOn(config.volume) - bytes - 16 * MiB < minFree) {
      failed.push(`${config.volume} would drop under ${config.minFreeGb ?? 15} GB free`)
      break
    }
    try {
      const tar = nextTar(path.join(there, set.login), set.day)
      const back = await pack(root, files, tar)
      const original = path.join(root, set.login, path.basename(tar))
      await append(manifest, [
        {
          mac: machine,
          original,
          archive: tar,
          bytes: back.bytes,
          sha256: back.sha,
          moved: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
          mtime: Math.floor(statSync(tar).mtimeMs / 1000),
          item: original,
          files: files.length,
          what: "old Claude session files, in a tar (its files listed beside it)",
          restore: `tar -xpf ${q(tar)} -C ${q(root)}`,
          keep_until: dayOf(Date.parse(set.day) + (COMPRESSED_KEEP_DAYS + 1) * DAY),
        },
      ])
      // One resumed or opened while the tar was made stays here too.
      const quiet = (await quietOf(files, held)) ?? []
      for (const f of quiet.filter(unchanged)) {
        await rm(f.file)
        freed += f.s.blocks * 512
      }
      tars.push({ tar, files: files.length, bytes })
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      failed.push(`${set.login} ${set.day}: ${why}`)
      break
    }
  }
  return { tars, freed, failed, more }
}

/**
 * Deletes each tar whose newest file could be 14 days old, as `dropCompressedTranscripts` does here,
 * with the list beside it: its name says its files' day. The drive's pruned.jsonl says so first, so
 * the archive extension's checks don't miss it. Returns how many went.
 */
export const dropArchivedSessions = async (config: SessionArchive, where: ArchiveWhere = {}) => {
  const { archive, there } = placesOf(config, where)
  const now = where.now ?? Date.now()
  if (!(where.mounted ?? isMounted)(config.volume) || !existsSync(there)) {
    return 0
  }
  const tars = readdirSync(there).flatMap((login) => {
    const folder = path.join(there, login)
    if (!lstatSync(folder).isDirectory()) {
      return []
    }
    return readdirSync(folder).flatMap((name) => {
      const day = /^sessions-(?<day>\d{4}-\d\d-\d\d)(?:-\d+)?\.tar$/u.exec(name)?.groups?.day
      return day !== undefined && Date.parse(day) + (COMPRESSED_KEEP_DAYS + 1) * DAY <= now
        ? [path.join(folder, name)]
        : []
    })
  })
  if (tars.length > 0) {
    await append(
      path.join(archive, "pruned.jsonl"),
      tars.map((tar) => ({
        path: path.relative(config.volume, tar),
        kb: Math.ceil(statSync(tar).size / 1024),
        why: `old Claude session files, kept ${COMPRESSED_KEEP_DAYS} days`,
        at: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
        by: "Switch's disk upkeep",
      })),
    )
  }
  for (const tar of tars) {
    await rm(tar, { force: true })
    await rm(tar.replace(/\.tar$/u, ".files.jsonl"), { force: true })
  }
  return tars.length
}
