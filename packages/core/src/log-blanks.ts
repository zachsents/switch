// Social Security numbers out of the logs programs write on a host themselves, which no write path
// of Switch's sees: an agent program's session files (Claude Code's `projects`, Codex's `sessions`,
// with each tool's call and output) and what its background commands print, and the logs of
// extensions and scripts. The brain's own copy is redacted as it's stored (brain's redact.ts). Each
// file is read as it grows, and an SSN's digits are written over in place, X for each: every other
// byte stays where it is, so what still appends to the file, or resumes from it, never notices. A
// Claude Code hook could rewrite an output before it's saved, but not a failed command's, nor what
// a call was given.
import { open, readdir, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { blankSsns } from "@switch/brain"
import { Effect } from "effect"

const EVERY = "1 minute"
const PIECE = 1024 * 1024
/** Read again before what's new: an SSN, or its name, may have been cut by the last read's end. */
const OVERLAP = 1024
/** As a host starts, a file untouched this long was read by one before it. */
const RECENT_MS = 86_400_000

/** What's under `folder` that's a log, any depth: links aren't followed. */
const filesUnder = async (folder: string, wanted: (file: string) => boolean) => {
  const all = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])
  return all
    .filter((f) => f.isFile())
    .map((f) => path.join(f.parentPath, f.name))
    .filter(wanted)
}

const foldersIn = async (folder: string) => {
  const all = await readdir(folder, { withFileTypes: true }).catch(() => [])
  return all.filter((f) => f.isDirectory()).map((f) => path.join(folder, f.name))
}

/** A session file, or a long output Claude Code keeps beside it; never a memory or a file of the user's. */
const sessionLog = (file: string) =>
  file.endsWith(".jsonl") || file.split(path.sep).includes("tool-results")

/** Every log on this machine a program writes itself: `dir` is Switch's folder. */
const logsOf = async (dir: string, home: string, background: string) => {
  const providers = await Promise.all(
    ["accounts", "logins"].map(async (kind) => await foldersIn(path.join(dir, kind))),
  )
  const logins = await Promise.all(providers.flat().map(foldersIn))
  const sessions = [
    path.join(home, ".claude"),
    path.join(home, ".codex"),
    ...logins.flat(),
  ].flatMap((login) => [path.join(login, "projects"), path.join(login, "sessions")])
  const kept = [
    ...(await foldersIn(path.join(dir, "extensions"))),
    ...(await foldersIn(path.join(dir, "host", "scripts"))),
  ].flatMap((folder) => [path.join(folder, "log"), path.join(folder, "log.1")])
  const found = await Promise.all([
    ...sessions.map(async (s) => await filesUnder(s, sessionLog)),
    filesUnder(background, (f) => f.endsWith(".output")),
  ])
  return [...kept, ...found.flat()]
}

/** Blanks the SSNs in `file` from `from` to `size`: how many bytes it wrote over. */
export const blankFile = async (file: string, from: number, size: number) => {
  const h = await open(file, "r+")
  let blanked = 0
  try {
    const buf = Buffer.alloc(Math.min(PIECE, size - from))
    for (let at = from; at < size; at += PIECE - OVERLAP) {
      // oxlint-disable-next-line no-await-in-loop -- a piece at a time: a session file is hundreds of MB
      const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, size - at), at)
      // A byte a character: where it is in the text is where it is in the file.
      const text = buf.toString("latin1", 0, bytesRead)
      const out = blankSsns(text)
      const changed = out === text ? 0 : text.length
      for (let i = 0; i < changed; i += 1) {
        if (out[i] !== text[i]) {
          let end = i + 1
          while (end < text.length && out[end] !== text[end]) {
            end += 1
          }
          // oxlint-disable-next-line no-await-in-loop -- only the digits: nothing else is touched
          await h.write(Buffer.from(out.slice(i, end), "latin1"), 0, end - i, at + i)
          blanked += end - i
          i = end
        }
      }
      if (at + bytesRead >= size || bytesRead === 0) {
        break
      }
    }
  } finally {
    await h.close()
  }
  return blanked
}

/** Where Claude Code keeps what its background commands print. */
const BACKGROUND = `/tmp/claude-${process.getuid?.() ?? 0}`

/** A look over every log, reading what's new in each since the last. */
export const logBlanker = (dir: string, home = os.homedir(), background = BACKGROUND) => {
  /** How far each has been read, null before the first look. */
  let read: Map<string, number> | null = null
  return async () => {
    const before = read
    const now = new Map<string, number>()
    let blanked = 0
    for (const file of await logsOf(dir, home, background)) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time: it's never in a hurry
      const s = await stat(file).catch(() => null)
      if (s !== null) {
        const known = before?.get(file)
        // Shorter than it was: made anew.
        const had = known === undefined || known > s.size ? 0 : known
        const old = before === null && Date.now() - s.mtimeMs > RECENT_MS
        if (!old && s.size > had) {
          // oxlint-disable-next-line no-await-in-loop -- as above
          const n = await blankFile(file, Math.max(0, had - OVERLAP), s.size).catch(() => null)
          // One that couldn't be read or written is looked at again.
          now.set(file, n === null ? had : s.size)
          blanked += n ?? 0
        } else {
          now.set(file, s.size)
        }
      }
    }
    read = now
    return blanked
  }
}

/** Looks over this host's logs for as long as it runs. */
export const blankingLogs = (dir: string) =>
  Effect.gen(function* blanking() {
    const look = logBlanker(dir)
    for (;;) {
      const blanked = yield* Effect.promise(look)
      if (blanked > 0) {
        yield* Effect.logInfo(`Blanked ${blanked} digits of Social Security numbers in logs`)
      }
      yield* Effect.sleep(EVERY)
    }
  })
