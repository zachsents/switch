// The cards open in the user's queue that need a tab here: one whose live view shows a session
// (`portal`), or whose Approve acts in one (`send`). Read whole from the log each time an item of
// theirs changes, so nothing here can drift from the queue.
import { isJson } from "./chrome.ts"
import type { OpenCard } from "./held-tabs.ts"

/** The session a call without one is on. */
export const DEFAULT_SESSION = "browser"

type Row = Readonly<Record<string, unknown>>
/** The brain, as `Switch.read` gives it. */
export type Read = (query: Row) => Promise<readonly Row[]>

/** What puts a card in the queue, and what takes it out. */
const PUT = ["item.opened", "item.revised", "item.reopened"]
const TAKEN = ["item.closed", "item.answered"]
export const ITEM_EVENTS = [...PUT, ...TAKEN]

/** How many of the newest cards on the browser are looked through for open ones. */
const NEWEST = 200

const strOf = (v: unknown) => (typeof v === "string" && v !== "" ? v : null)
const byItem = (rows: readonly Row[]) => new Map(rows.map((r) => [String(r["payload.id"]), r]))

/** Whether an item's event is about a card on `app`, by what it says of itself. */
export const concerns = (app: string, payload: unknown) => {
  const on = (key: string) => {
    const part = isJson(payload) ? payload[key] : null
    return isJson(part) && part.app === app
  }
  return on("portal") || on("send")
}

export const openCards = async (read: Read, app: string): Promise<OpenCard[]> => {
  const newest = async (where: readonly Row[]) =>
    await read({
      where,
      latest: "payload.id",
      fields: [
        "seq",
        "payload.id",
        "payload.portal.app",
        "payload.portal.session",
        "payload.portal.url",
        "payload.send.app",
        "payload.send.args.session",
      ],
      limit: NEWEST,
    })
  const put = { field: "type", op: "in", value: PUT }
  const ours = await Promise.all(
    ["payload.portal.app", "payload.send.app"].map(
      async (field) => await newest([put, { field, value: app }]),
    ),
  )
  const ids = [...new Set(ours.flat().map((r) => String(r["payload.id"])))]
  if (ids.length === 0) {
    return []
  }
  const groups: string[][] = []
  for (let i = 0; i < ids.length; i += NEWEST) {
    groups.push(ids.slice(i, i + NEWEST))
  }
  const found = await Promise.all(
    groups.map(async (group) => {
      const these = { field: "payload.id", op: "in", value: group }
      return await Promise.all([
        newest([put, these]),
        newest([{ field: "type", op: "in", value: TAKEN }, these]),
        // The agent's own word that it's ready: neither the user's nor the core's touch of it, nor
        // the agent taking it out to rework.
        newest([
          put,
          these,
          { field: "source", value: "agent" },
          { field: "payload.revising", op: "exists", value: false },
        ]),
      ])
    }),
  )
  return found.flatMap(([last, taken, ready]) => {
    const gone = byItem(taken)
    const said = byItem(ready)
    return last.flatMap((r) => {
      const item = String(r["payload.id"])
      if (Number(gone.get(item)?.seq ?? -1) > Number(r.seq)) {
        return []
      }
      const seq = Number(said.get(item)?.seq ?? r.seq)
      const shows = r["payload.portal.app"] === app ? strOf(r["payload.portal.session"]) : null
      const acts =
        r["payload.send.app"] === app
          ? (strOf(r["payload.send.args.session"]) ?? DEFAULT_SESSION)
          : null
      const url = strOf(r["payload.portal.url"])
      return [...new Set([shows, acts])].flatMap((session) =>
        session === null
          ? []
          : [
              {
                item,
                session,
                seq,
                acts: session === acts,
                ...(session === shows && url !== null && { start: url }),
              },
            ],
      )
    })
  })
}
