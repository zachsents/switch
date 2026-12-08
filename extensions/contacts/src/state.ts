// What the extension remembers between runs, beside its log: how far the brain's messages are all
// read and when they last were, how far its log has gone out, and when each address book was first
// taken in (nothing goes out to a book before that): Apple, and each Google account.
import { readFileSync } from "node:fs"
import path from "node:path"
import { writeFileAtomic } from "switch-ext-kit"

import { isJson, parse, rec } from "./json.ts"
import { DIR } from "./store.ts"

const STATE = path.join(DIR, "contacts-state.json")

export interface State {
  /** The brain's seq through which every message has been read. */
  brain: number
  /** When a look last found every message read, as epoch ms; 0 before the first. */
  caughtUp: number
  forwarded: number
  pushedThrough: number
  /** When each book was imported, as epoch ms; `google` the one account of a version before accounts. */
  imported: { apple?: number; google?: number }
  /** When each Google account was imported, as epoch ms, by account. */
  googles: Record<string, number>
  /**
   * The Google account a version before accounts used: its links and pushes name no account. Set
   * the first time an account is seen, to the first connected, as that version took.
   */
  legacy?: string
}

const num = (v: unknown) => (typeof v === "number" ? v : 0)

const importedOf = (v: unknown): State["imported"] => {
  const r = rec(v)
  return {
    ...(typeof r.apple === "number" ? { apple: r.apple } : {}),
    ...(typeof r.google === "number" ? { google: r.google } : {}),
  }
}

const googlesOf = (v: unknown): State["googles"] => {
  const out: Record<string, number> = {}
  if (isJson(v)) {
    for (const [k, t] of Object.entries(v)) {
      if (typeof t === "number") {
        out[k] = t
      }
    }
  }
  return out
}

export const load = (): State => {
  try {
    const s = rec(parse(readFileSync(STATE, "utf-8")))
    return {
      brain: num(s.brain),
      caughtUp: num(s.caughtUp),
      forwarded: num(s.forwarded),
      pushedThrough: num(s.pushedThrough),
      imported: importedOf(s.imported),
      googles: googlesOf(s.googles),
      ...(typeof s.legacy === "string" ? { legacy: s.legacy } : {}),
    }
  } catch {
    return { brain: 0, caughtUp: 0, forwarded: 0, pushedThrough: 0, imported: {}, googles: {} }
  }
}

/** `s` over what's on disk: when each book was imported only ever gains, and the legacy account stays. */
const write = (s: State) => {
  const disk = load()
  const legacy = disk.legacy ?? s.legacy
  writeFileAtomic(
    STATE,
    JSON.stringify({
      ...s,
      imported: { ...disk.imported, ...s.imported },
      googles: { ...disk.googles, ...s.googles },
      ...(legacy === undefined ? {} : { legacy }),
    }),
  )
}

/** Saves the state, keeping what's imported whoever saved last. */
export const save = (s: State) => {
  write(s)
}

/** Marks Apple or a Google account imported, keeping whatever else changed on disk meanwhile. */
export const markImported = (book: "apple" | { google: string }) => {
  const s = load()
  if (book === "apple") {
    write({ ...s, imported: { ...s.imported, apple: Date.now() } })
  } else {
    write({ ...s, googles: { ...s.googles, [book.google]: Date.now() } })
  }
}

/** When a Google account was imported: the one-account version's import counts for its account. */
export const googleImported = (s: State, account: string) =>
  s.googles[account] ?? (account === s.legacy ? s.imported.google : undefined)

/**
 * The first time accounts are seen, the first is taken for the one-account version's (the one it
 * used): its links, pushes and import carry over. Once set, it stays.
 */
export const settleLegacy = (accounts: readonly string[]) => {
  const s = load()
  const [first] = accounts
  if (s.legacy === undefined && first !== undefined) {
    write({ ...s, legacy: first })
  }
}
