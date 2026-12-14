// Who each phone, email and handle belongs to, as a message's sender carries it: what Switch's
// inbox links senders by, asked of Contacts wherever the core runs. Only one held by exactly one
// live person: a shared one stays unresolved, never decided by confidence.
import type { Database } from "bun:sqlite"

import { phoneKey } from "./text.ts"

/** A field as a sender's key (`phone:5550100000`, `email:a@b.co`, `handle:instagram:a`). */
const senderKey = (kind: string, norm: string) => {
  if (kind !== "handle" || !norm.startsWith("imessage:")) {
    return `${kind}:${norm}`
  }
  // Messages' own handle for someone is their phone or email: the same key.
  const bare = norm.slice("imessage:".length)
  if (bare.includes("@")) {
    return `email:${bare}`
  }
  const phone = phoneKey(bare)
  return phone === "" ? null : `phone:${phone}`
}

/** Each sender key held by one live person, to their id. */
export const distinctOwners = (db: Database): Record<string, string> => {
  const owners = new Map<string, string | null>()
  const rows = db
    .query<{ person: string; kind: string; norm: string }, []>(
      `SELECT f.person, f.kind, f.norm FROM fields f JOIN people p ON p.id = f.person
       WHERE f.kind IN ('phone', 'email', 'handle') AND f.suggested = 0 AND f.norm != ''
         AND p.merged_into IS NULL AND p.retired = 0`,
    )
    .all()
  for (const row of rows) {
    const key = senderKey(row.kind, row.norm)
    if (key === null) {
      continue
    }
    const other = owners.get(key)
    owners.set(key, other === undefined || other === row.person ? row.person : null)
  }
  const out: Record<string, string> = {}
  for (const [key, person] of owners) {
    if (person !== null) {
      out[key] = person
    }
  }
  return out
}
