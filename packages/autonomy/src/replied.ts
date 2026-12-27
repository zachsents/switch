// What the user's words and taps answer, for the checks that read them as their approval (steer.ts,
// bypass.ts, core's asks.ts). "you do this please" says nothing without the card it was written on,
// nor does a yes without the words it's on. Dec 27: the steer check read that message without its
// card, and refused two steers passing on what the user had asked for. Words on one card are shown
// on that card alone, so they never read as an answer to another.
import type { Database } from "bun:sqlite"
import { repliesTo, whoOf } from "@switch/brain"
import type { ReplyRef } from "@switch/brain"

import { itemAt } from "./items.ts"
import type { ItemFields } from "./items.ts"

export const when = (ms: number) =>
  Temporal.Instant.fromEpochMilliseconds(ms)
    .toZonedDateTimeISO(Temporal.Now.timeZoneId())
    .toLocaleString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    })

export const ago = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) {
    return `${m}m ago`
  }
  return m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`
}

export const flat = (text: string, max: number) =>
  text.replaceAll(/\s+/gu, " ").trim().slice(0, max)

/** What a card asks, in up to `max` characters: its body, the options it gives, the words it would send. */
export const askedOf = (i: ItemFields, max: number) =>
  flat(
    [
      i.body,
      ...(i.options === undefined ? [] : [`Options: ${i.options.join(" / ")}`]),
      ...(i.drafts ?? []).map((d) => `${d.label}: ${d.text}`),
    ].join(" "),
    max,
  )

const WHOSE = { agent: "Switch's", peer: "another agent's", user: "their own" } as const

const whoseMessage = (db: Database, seq: number) => {
  const row = db
    .query<{ source: string }, [number]>("SELECT source FROM messages WHERE seq = ?")
    .get(seq)
  return row === null ? "a" : WHOSE[whoOf(row.source)]
}

const answered = (db: Database, seq: number, r: ReplyRef, max: number) => {
  if (r.kind !== "ask") {
    const what = r.kind === "quote" ? "these words of" : "all of"
    return `${what} ${whoseMessage(db, r.seq)} message: "${flat(r.text, 300)}"`
  }
  const card = itemAt(db, r.id, seq)
  if (card === null) {
    return `card ${r.id}`
  }
  const asked = max === 0 ? "" : askedOf(card, max)
  return `card ${r.id} "${flat(card.title, 120)}"${asked === "" ? "" : ` (it asked: "${asked}")`}`
}

/**
 * What the user's message `seq` was a reply on, to go before its words: each card by id and title,
 * with up to `max` characters of what it asked them then, and each message or passage by its words,
 * each with the reply they gave it alone, when they gave one. "" when it was on nothing.
 */
export const repliedOn = (db: Database, seq: number, max: number) => {
  const on = repliesTo(db, seq).map((r) => {
    const reply = flat(r.reply ?? "", 300)
    return `${answered(db, seq, r, max)}${reply === "" ? "" : `, to which they wrote "${reply}"`}`
  })
  return on.length === 0 ? "" : `, replying on ${on.join("; and on ")}`
}

interface Tap {
  readonly space: string
  readonly time: number
  readonly source: string
  readonly reaction: "yes" | "no"
  readonly words: string
  readonly part: number
}

/**
 * The user's yes and no taps, on a message or on words of one, with what each is on, newest first.
 * One on words has its own time, by its event (`at` is that event's seq); one on a whole message
 * has the message's, the only one kept.
 */
export const theirTaps = (
  db: Database,
  o: {
    readonly since: number
    readonly now: number
    readonly space?: string
    readonly limit: number
  },
) =>
  db
    .query<Tap, [number, number, string | null, number]>(
      `SELECT * FROM (
         SELECT m.space, e.time, m.source, r.reaction, r.text AS words, 1 AS part
           FROM part_reactions r JOIN events e ON e.seq = r.at JOIN messages m ON m.seq = r.seq
           WHERE r.side = 'user' AND r.reaction IN ('yes', 'no')
         UNION ALL SELECT m.space, m.time, m.source, r.reaction, m.text AS words, 0 AS part
           FROM reactions r JOIN messages m ON m.seq = r.seq
           WHERE r.side = 'user' AND r.reaction IN ('yes', 'no'))
       WHERE time > ?1 AND time <= ?2 AND (?3 IS NULL OR space = ?3) ORDER BY time DESC LIMIT ?4`,
    )
    .all(o.since, o.now, o.space ?? null, o.limit)
    .map((t) => {
      const on = `${t.part === 1 ? "these words of " : ""}${WHOSE[whoOf(t.source)]} message`
      return `- ${when(t.time)} (${ago(o.now - t.time)}), in ${t.space}: ${t.reaction} on ${on}: "${flat(t.words, 500)}"`
    })
