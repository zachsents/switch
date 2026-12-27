// What a steer (task_steer) is read against: what the record has of the user's own. One piece of
// work telling another what to do is ordinary, and the task it reaches holds the user's rules
// itself; what's held is a steer that passes something off as the user's approval, since only their
// own message or tap approves (gate.ts `APPROVAL`). So the check reads those, from the record, and
// not what the steering turn says it read.
import type { Database } from "bun:sqlite"
import { saidSql, userName } from "@switch/brain"

import { ago, flat, when } from "./bypass.ts"
import { getItem, items } from "./items.ts"
import type { ActionItem } from "./items.ts"

const DAY = 24 * 3600 * 1000
/** How far back their latest words, answers and yeses go, and their words on what it's about. */
const LATELY_MS = 3 * DAY
const ABOUT_MS = 14 * DAY

interface Said {
  readonly space: string
  readonly text: string
  readonly time: number
  /** The cards it replies on, by id, a comma apart. */
  readonly cards?: string | null
}

const onCards = (m: Said) => (typeof m.cards === "string" ? `, replying on card ${m.cards}` : "")

const line = (m: Said, now: number) =>
  `- ${when(m.time)} (${ago(now - m.time)}), in ${m.space}${onCards(m)}: ${flat(m.text, 500)}`

/** All the user's own messages, newest first: never the agent's, nor another agent's. */
const theirs = (db: Database, now: number) =>
  db
    .query<Said, [number]>(
      `SELECT space, time, ${saidSql("messages")} AS text,
         (SELECT group_concat(json_extract(j.value, '$.id')) FROM message_replies r, json_each(r.refs) j
           WHERE r.seq = messages.seq AND json_extract(j.value, '$.kind') = 'ask') AS cards
       FROM messages
       WHERE source NOT IN ('agent', 'peer') AND time <= ? ORDER BY seq DESC`,
    )
    .all(now)
    .filter((m) => m.text !== "")

/** Words alone, so a quote is found whatever its punctuation, case or spacing. */
const bare = (text: string) =>
  text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim()

const QUOTES = /"(?<straight>[^"]{6,})"|“(?<curly>[^”]{6,})”/gu

/** What a steer quotes, each cut where it leaves words out ("…", "..."). */
export const quotesIn = (text: string) =>
  [...text.matchAll(QUOTES)]
    .flatMap((m) => (m.groups?.straight ?? m.groups?.curly ?? "").split(/…|\.{3}/u))
    .map(bare)
    .filter((q) => q.includes(" "))

/** Whether the user closed a card themselves (Done or dismiss, on a device of theirs), not an agent, an extension or the core. */
const closedByThem = (db: Database, i: ActionItem) =>
  i.closedAt !== null &&
  db
    .query(
      `SELECT 1 FROM events WHERE time = ? AND type = 'item.closed' AND json_extract(payload, '$.id') = ?
         AND source IN ('desktop', 'iphone', 'user')`,
    )
    .get(i.closedAt, i.id) !== null

/** The share of a quote's words a message must have to be the one it retells. */
const CLOSE = 0.75
/** Messages this close together read as one. */
const JOINED_MS = 5 * 60 * 1000

/**
 * What they wrote that a quote of theirs comes from, and whether word for word; else the closest
 * that has most of its words, since a quote is often retold with a word dropped ("if you need
 * compute, just make it happen" for "if you need some compute just make it happen").
 */
const sourceOf = (quote: string, all: readonly Said[]) => {
  // Newest first, each with the one before it when it carried on from it: a quote may join the two.
  const exact = all.find((m, i) => {
    const before = all.slice(i + 1).find((b) => b.space === m.space)
    const joined = before !== undefined && m.time - before.time < JOINED_MS ? before.text : ""
    return bare(m.text).includes(quote) || bare(`${joined} ${m.text}`).includes(quote)
  })
  if (exact !== undefined) {
    return { said: exact, exact: true }
  }
  const words = [...new Set(quote.split(" "))]
  const [closest] = all
    .map((m) => {
      const have = new Set(bare(m.text).split(" "))
      return { said: m, share: words.filter((w) => have.has(w)).length / words.length }
    })
    .toSorted((a, b) => b.share - a.share)
  return closest !== undefined && closest.share >= CLOSE
    ? { said: closest.said, exact: false }
    : null
}

/**
 * Of `all`, those most about what `text` is: by the telling words they share (one few of them have
 * counts most) for their length, so a short "rent some compute" isn't lost under long ones.
 */
const about = (text: string, all: readonly Said[], k: number) => {
  const sets = all.map((m) => new Set(bare(m.text).split(" ")))
  const weights = [...new Set(bare(text).split(" "))]
    .filter((w) => w.length > 3)
    .map((w) => ({ w, n: sets.filter((s) => s.has(w)).length }))
    .filter(({ n }) => n > 0)
    .map(({ w, n }) => ({ w, by: Math.log(1 + all.length / n) }))
  return all
    .map((m, i) => {
      const has = sets[i] ?? new Set<string>()
      const shared = weights.reduce((sum, { w, by }) => sum + (has.has(w) ? by : 0), 0)
      return { m, score: shared / Math.sqrt(has.size + 4) }
    })
    .filter(({ score }) => score > 0)
    .toSorted((a, b) => b.score - a.score)
    .slice(0, k)
    .map(({ m }) => m)
}

/** What the user answered on a card, in a few words; else that it's open, or who closed it. */
const answerOf = (db: Database, i: ActionItem) => {
  const a = i.answer
  if (a === null && i.status === "open") {
    return "open, no answer tapped"
  }
  if (a === null) {
    return closedByThem(db, i)
      ? `they closed it as ${i.status}`
      : `closed as ${i.status} by Switch, with no answer of theirs on it`
  }
  const approved = a.approved === true ? "approved" : "declined"
  return [
    a.approved === undefined ? "" : approved,
    a.choice === undefined ? "" : `chose "${flat(a.choice, 200)}"`,
    a.text === undefined ? "" : `wrote "${flat(a.text, 400)}"`,
  ]
    .filter((s) => s !== "")
    .join(", ")
}

/** A card, how it was answered, and what they last wrote replying on it in the chat (`all`). */
const card = (db: Database, i: ActionItem, all: readonly Said[], now: number) => {
  const closed = i.closedAt === null ? "" : `, ${ago(now - i.closedAt)}`
  const reply = all.find((m) => m.cards?.split(",").includes(i.id) === true)
  const wrote = reply === undefined ? "" : `; they wrote on it: "${flat(reply.text, 400)}"`
  return `- ${i.id} "${flat(i.title, 120)}" (${i.space}): ${answerOf(db, i)}${closed}${wrote}`
}

/** Their yes (a tapback) on the agent's messages, or on words of one, with what they said yes to. */
const yeses = (db: Database, now: number) =>
  db
    .query<Said, [number, number, number, number]>(
      `SELECT m.space, r.at AS time, r.text FROM part_reactions r JOIN messages m ON m.seq = r.seq
         WHERE r.side = 'user' AND r.reaction = 'yes' AND r.at > ? AND r.at <= ?
       UNION ALL SELECT m.space, m.time, m.text FROM reactions r JOIN messages m ON m.seq = r.seq
         WHERE r.side = 'user' AND r.reaction = 'yes' AND m.time > ? AND m.time <= ?
       ORDER BY time DESC LIMIT 10`,
    )
    .all(now - LATELY_MS, now, now - LATELY_MS, now)

const section = (head: string, lines: readonly string[]) =>
  `${head}:\n${lines.length === 0 ? "none" : lines.join("\n")}`

/** The user's own words, answers and yeses that bear on a steer sent from `space`, as of `now`. */
export const theirRecord = (db: Database, space: string, text: string, now: number) => {
  const all = theirs(db, now)
  const lately = all.filter((m) => m.time > now - LATELY_MS)
  const here = lately.filter((m) => m.space === space).slice(0, 15)
  const elsewhere = lately.filter((m) => m.space !== space).slice(0, 8)
  const shown = new Set([...here, ...elsewhere])
  const older = all.filter((m) => m.time > now - ABOUT_MS && !shown.has(m))
  const quotes = [...new Set(quotesIn(text))].map((q) => ({ q, from: sourceOf(q, all) }))
  const named = [...new Set(text.match(/\bi-[0-9a-f]{10}\b/gu))].flatMap((id) => {
    const i = getItem(db, id)
    return i !== null && i.openedAt <= now ? [i] : []
  })
  const answered = items(db, { status: "answered" })
    .filter((i) => (i.closedAt ?? 0) > now - LATELY_MS && (i.closedAt ?? 0) <= now)
    .toSorted((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
  const cards = new Map(
    [
      ...named,
      ...answered.filter((i) => i.space === space).slice(0, 12),
      ...answered.filter((i) => i.space !== space).slice(0, 6),
    ].map((i) => [i.id, i]),
  )
  return [
    `It's now ${when(now)}. The record of what's the user's own (their name: ${userName(db)}). The steer comes from the work in ${space}.`,
    section(
      "What they wrote there lately, newest last",
      here.toReversed().map((m) => line(m, now)),
    ),
    section(
      "What they wrote elsewhere lately, newest last",
      elsewhere.toReversed().map((m) => line(m, now)),
    ),
    section(
      "Before those, what they wrote with the most of the steer's words in it",
      about(text, older, 10)
        .toSorted((a, b) => a.time - b.time)
        .map((m) => line(m, now)),
    ),
    section(
      "Words the steer quotes, looked for in all they ever wrote",
      quotes.map(({ q, from }) =>
        from === null
          ? `- "${flat(q, 200)}": not in anything they wrote`
          : `- "${flat(q, 200)}": ${from.exact ? "word for word in" : "closest is"} ${line(from.said, now).slice(2)}`,
      ),
    ),
    section(
      "Cards of theirs, with what they answered",
      [...cards.values()].map((i) => card(db, i, all, now)),
    ),
    section(
      "What they tapped yes on",
      yeses(db, now).map((m) => line(m, now)),
    ),
  ].join("\n\n")
}
