import type { Database } from "bun:sqlite"
import { threads } from "./events.ts"

interface Work {
  readonly thread: string
  readonly title: string
  readonly status: string
  readonly lifetime?: string
  readonly waiting_on?: string | null
  readonly last_action?: string | null
  readonly link: string
}

const short = (s: string) => s.replaceAll(/\s+/gu, " ").slice(0, 96)
const show = (w: Work) =>
  [
    w.link,
    short(w.title),
    w.status,
    w.lifetime,
    short(w.last_action ?? ""),
    short(w.waiting_on ?? ""),
  ]
    .filter(Boolean)
    .join(" · ")

/** Same projection as a work query. Exact references outrank active children. */
export const liveWork = (db: Database, parent: string, text: string) => {
  const source = threads.sources?.find((s) => s.name === "work")
  if (!source) {
    return []
  }
  const rows = new Map<string, string>()
  const work = db.query<Work, [string]>(`SELECT * FROM (${source.select}) WHERE thread=?`)
  for (const id of new Set(text.match(/\btask-[a-f\d]{12}\b/gu)?.slice(0, 6))) {
    const w = work.get(id)
    if (w) {
      rows.set(id, show(w))
    }
  }
  for (const id of new Set(
    [...text.matchAll(/(?<id>\bi-[a-f\d]{10,16}\b|(?<=\/item\/|on item |item: )[\w:-]+)/gu)]
      .slice(0, 6)
      .map((m) => m.groups?.id ?? ""),
  )) {
    const item = db
      .query<{ title: string; status: string }, [string]>(
        "SELECT json_extract(data,'$.title') title,status FROM action_items WHERE id=?",
      )
      .get(id)
    if (item) {
      rows.set(`item:${id}`, `switchboard://item/${id} · ${short(item.title)} · ${item.status}`)
    }
  }
  const active = db
    .query<Work, [string]>(
      `SELECT * FROM (${source.select}) WHERE parent=? AND status IN ('running','waiting','limited','idle','blocked') ORDER BY status='blocked', n DESC LIMIT 8`,
    )
    .all(parent)
  for (const w of active) {
    rows.set(w.thread, show(w))
  }
  return [...rows.values()]
}
