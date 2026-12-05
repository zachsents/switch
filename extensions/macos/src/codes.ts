// A sign-in code a site texted, read from this Mac's Messages for the browser's sign-in, so it never
// has to ask the user for one. Whichever Mac is signed in to iMessage has it; the others answer none.
// The browser reaches it as `authentication_code` on Switch's local transport (app-only, never the agent).
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** chat.db's times count from 2001-01-01, in nanoseconds (seconds in old rows). */
const APPLE_EPOCH = 978_307_200_000
const appleMs = (date: number) => (date > 1e12 ? date / 1e6 : date * 1000) + APPLE_EPOCH

/** A site's name as its messages say it: accounts.hetzner.com → hetzner, foo.co.uk → foo. */
export const brandOf = (site: string) => {
  const labels = site
    .toLowerCase()
    .replace(/^www\./u, "")
    .split(".")
    .filter(Boolean)
  const second = labels.at(-2) ?? ""
  const tld = labels.at(-1) ?? ""
  const generic =
    tld.length === 2 && ["co", "com", "net", "org", "ac", "gov", "edu"].includes(second)
  return (generic ? labels.at(-3) : second) ?? ""
}

/** The words of a message whose text column is empty: its attributedBody (a typedstream). */
export const decodeBody = (blob: Uint8Array | null): string | null => {
  if (!blob) {
    return null
  }
  const bytes = Buffer.from(blob)
  const at = bytes.indexOf("NSString")
  if (at === -1) {
    return null
  }
  let j = bytes.indexOf("+", at + 8)
  if (j < 0 || j > at + 16) {
    return null
  }
  j += 1
  let n = bytes[j] ?? 0
  j += 1
  if (n === 0x81) {
    n = bytes.readUInt16LE(j)
    j += 2
  } else if (n === 0x82) {
    n = bytes.readUInt32LE(j)
    j += 4
  }
  return bytes.subarray(j, j + n).toString("utf-8")
}

/** One unambiguous code near a code label (or a message that's all about one); never any number. */
export const codeIn = (text: string): string | null => {
  const found = new Set<string>()
  const near = [
    /(?:verification|security|sign[ -]?in|log[ -]?in|one[ -]?time|authentication|confirmation|access|passcode)\s+(?:code|password|pin)[^\d\n]{0,40}\s*(?<code>\d{4,8})\b/giu,
    /\b(?<code>\d{4,8})\b[^\n]{0,40}(?:verification|security|sign[ -]?in|log[ -]?in|one[ -]?time|authentication|confirmation|access|passcode)\s+(?:code|password|pin)/giu,
    /\b(?:code|passcode|pin)\b[^\d\n]{0,20}(?<code>\d{4,8})\b/giu,
    /\b(?<code>\d{4,8})\b\s+is your\b/giu,
  ]
  for (const pattern of near) {
    for (const m of text.matchAll(pattern)) {
      const code = m.groups?.code
      if (code !== undefined) {
        found.add(code)
      }
    }
  }
  const [only, ...more] = found
  return only !== undefined && more.length === 0 ? only : null
}

interface Row {
  readonly guid: string
  readonly date: number
  readonly text: string | null
  readonly body: Uint8Array | null
}

const used = new Set<string>()

/**
 * The newest code from `site` texted to this Mac since `since` (epoch ms), each message's code used
 * once. `db` is chat.db (Messages' own, by default).
 */
export const textedCode = (
  site: string,
  since: number,
  db = path.join(homedir(), "Library/Messages/chat.db"),
): { found: boolean; code?: string } => {
  const now = Date.now()
  if (!Number.isFinite(since) || since < now - 10 * 60_000 || since > now) {
    throw new Error("Challenge expired")
  }
  const brand = brandOf(site)
  if (brand.length < 2) {
    throw new Error("A site is required")
  }
  if (!existsSync(db)) {
    return { found: false }
  }
  const con = new Database(db, { readonly: true })
  try {
    const after = (since - APPLE_EPOCH) * 1e6
    const rows = con
      .query<Row, [number]>(
        "SELECT guid, date, text, attributedBody AS body FROM message WHERE is_from_me = 0 AND date >= ? ORDER BY date DESC LIMIT 50",
      )
      .all(after)
    for (const row of rows) {
      const words = row.text ?? decodeBody(row.body) ?? ""
      if (used.has(row.guid) || appleMs(row.date) < since || !words.toLowerCase().includes(brand)) {
        continue
      }
      const code = codeIn(words)
      if (code !== null) {
        used.add(row.guid)
        return { found: true, code }
      }
    }
    return { found: false }
  } finally {
    con.close()
  }
}
