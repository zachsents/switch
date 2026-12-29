// What a steer (task_steer) is read against: what the record has of the user's own. One piece of
// work telling another what to do is ordinary, and the task it reaches holds the user's rules
// itself; what's held is a steer that passes something off as the user's approval, since only their
// own message or tap approves (gate.ts `APPROVAL`). So the check reads those, from the record, and
// not what the steering turn says it read.
import type { Database } from "bun:sqlite"
import { repliesTo, saidSql, userName, wordsOf } from "@switch/brain"

import { getItem, itemAt, items } from "./items.ts"
import type { ActionItem } from "./items.ts"
import { ago, askedOf, flat, repliedOn, theirTaps, when } from "./replied.ts"

const DAY = 24 * 3600 * 1000
/** How far back their latest words, answers and yeses go, and their words on what it's about. */
const LATELY_MS = 3 * DAY
const ABOUT_MS = 14 * DAY
/** How much of what a card asked is shown: beside words on it, and for a card the steer names. */
const ASKED = 500
const ASKED_NAMED = 2000
/** How much of a message of theirs is shown: more for a closing, held when their words are cut off. */
const WORDS = 500
const WORDS_CLOSING = 1500

interface Said {
  readonly seq: number
  readonly space: string
  /** All their words in it; and those that answer nothing it replies to by itself. */
  readonly text: string
  readonly own: string
  readonly time: number
  /** The cards it replies on, by id, a comma apart: one it was typed on, or refs to one. */
  readonly cards: string | null
}

const line = (db: Database, m: Said, now: number, asked = ASKED, words = WORDS) =>
  `- ${when(m.time)} (${ago(now - m.time)}), in ${m.space}${repliedOn(db, m.seq, asked)}: ${flat(m.text, words)}`

/** All the user's own messages, newest first: never the agent's, another agent's, nor one unsent. */
const theirs = (db: Database, now: number) =>
  db
    .query<Said, [number]>(
      `SELECT seq, space, time, text AS own, ${saidSql("messages")} AS text,
         (SELECT group_concat(id) FROM (
           SELECT messages.item AS id WHERE messages.item IS NOT NULL
           UNION SELECT json_extract(j.value, '$.id') FROM message_replies r, json_each(r.refs) j
             WHERE r.seq = messages.seq AND json_extract(j.value, '$.kind') = 'ask')) AS cards
       FROM messages
       WHERE source NOT IN ('agent', 'peer') AND time <= ?
         AND NOT EXISTS (SELECT 1 FROM message_unsends u WHERE u.seq = messages.seq)
       ORDER BY seq DESC`,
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

/** What `m` says on card `id`: the reply it gives that card, and its words to no card by itself. */
const wordsOn = (db: Database, m: Said, id: string) =>
  wordsOf(
    m.own,
    repliesTo(db, m.seq).filter((r) => r.kind === "ask" && r.id === id),
  )

/** How many of their latest messages on a card are shown with it. */
const WROTE = 3

/**
 * A card, how it was answered, and what they last wrote on it in the chat (`all`), newest last; one
 * the steer names (`named`) with what it asked, as it read when they last wrote on it.
 */
const card = (
  db: Database,
  i: ActionItem,
  all: readonly Said[],
  at: { readonly now: number; readonly named: boolean },
) => {
  const closed = i.closedAt === null ? "" : `, ${ago(at.now - i.closedAt)}`
  const replies = all
    .filter((m) => m.cards?.split(",").includes(i.id) === true)
    .map((m) => ({ m, words: flat(wordsOn(db, m, i.id), 400) }))
    .filter(({ words }) => words !== "")
    .slice(0, WROTE)
  const [last] = replies
  const wrote = replies
    .toReversed()
    .map(({ m, words }) => `; they wrote on it ${ago(at.now - m.time)}: "${words}"`)
    .join("")
  const asking = (last === undefined ? null : itemAt(db, i.id, last.m.seq)) ?? i
  const asked = at.named ? `; it asked: "${askedOf(asking, ASKED_NAMED)}"` : ""
  return `- ${i.id} "${flat(i.title, 120)}" (${i.space}): ${answerOf(db, i)}${closed}${wrote}${asked}`
}

const section = (head: string, lines: readonly string[]) =>
  `${head}:\n${lines.length === 0 ? "none" : lines.join("\n")}`

interface About {
  readonly what: "steer" | "closing"
  /** Cards shown whether or not its text names them. */
  readonly cards: readonly string[]
}

const STEER: About = { what: "steer", cards: [] }

/** What other agents wrote in `space` lately, each by its name: shown apart, as never the user's. */
const others = (db: Database, space: string, now: number) =>
  db
    .query<{ name: string | null; text: string; time: number }, [string, number, number]>(
      `SELECT s.name, m.text, m.time FROM messages m LEFT JOIN message_senders s ON s.seq = m.seq
         WHERE m.space = ? AND m.source = 'peer' AND m.time > ? AND m.time <= ?
           AND NOT EXISTS (SELECT 1 FROM message_unsends u WHERE u.seq = m.seq)
         ORDER BY m.seq DESC LIMIT 8`,
    )
    .all(space, now - LATELY_MS, now)
    .toReversed()
    .map(
      (m) =>
        `- ${when(m.time)} (${ago(now - m.time)}), ${m.name ?? "an agent"}: ${flat(m.text, 500)}`,
    )

/**
 * What closing a card is read against (app.ts `close_item`): the user's own words, taps and answers,
 * the card first with what it asked and what they wrote on it, and other agents' words apart. Whose
 * each is comes from its event's source, never from how it reached the turn.
 */
export const closingRecord = (
  db: Database,
  item: Pick<ActionItem, "id" | "space">,
  text: string,
  now: number,
) =>
  [
    theirRecord(db, item.space, text, now, { what: "closing", cards: [item.id] }),
    section(
      "What other agents wrote there lately (never the user's word)",
      others(db, item.space, now),
    ),
  ].join("\n\n")

/**
 * The user's own words, answers and yeses that bear on a steer sent from `space`, or on closing a
 * card there, as of `now`; `cards` are shown whether or not `text` names them.
 */
export const theirRecord = (
  db: Database,
  space: string,
  text: string,
  now: number,
  of: About = STEER,
) => {
  const words = of.what === "closing" ? WORDS_CLOSING : WORDS
  const all = theirs(db, now)
  const lately = all.filter((m) => m.time > now - LATELY_MS)
  const here = lately.filter((m) => m.space === space).slice(0, 15)
  const elsewhere = lately.filter((m) => m.space !== space).slice(0, 8)
  const shown = new Set([...here, ...elsewhere])
  const older = all.filter((m) => m.time > now - ABOUT_MS && !shown.has(m))
  const quotes = [...new Set(quotesIn(text))].map((q) => ({ q, from: sourceOf(q, all) }))
  const named = [...new Set([...of.cards, ...(text.match(/\bi-[0-9a-f]{10}\b/gu) ?? [])])].flatMap(
    (id) => {
      const i = getItem(db, id)
      return i !== null && i.openedAt <= now ? [i] : []
    },
  )
  const answered = items(db, { status: "answered" })
    .filter((i) => (i.closedAt ?? 0) > now - LATELY_MS && (i.closedAt ?? 0) <= now)
    .toSorted((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
  const names = new Set(named.map((i) => i.id))
  const cards = new Map(
    [
      ...named,
      ...answered.filter((i) => i.space === space).slice(0, 12),
      ...answered.filter((i) => i.space !== space).slice(0, 6),
    ].map((i) => [i.id, i]),
  )
  return [
    `It's now ${when(now)}. The record of what's the user's own (their name: ${userName(db)}). The ${of.what} comes from the work in ${space}.`,
    section(
      "What they wrote there lately, newest last",
      here.toReversed().map((m) => line(db, m, now, ASKED, words)),
    ),
    section(
      "What they wrote elsewhere lately, newest last",
      elsewhere.toReversed().map((m) => line(db, m, now, ASKED, words)),
    ),
    section(
      `Before those, what they wrote with the most of the ${of.what}'s words in it`,
      about(text, older, 10)
        .toSorted((a, b) => a.time - b.time)
        .map((m) => line(db, m, now, ASKED, words)),
    ),
    section(
      `Words the ${of.what} quotes, looked for in all they ever wrote`,
      quotes.map(({ q, from }) =>
        from === null
          ? `- "${flat(q, 200)}": not in anything they wrote`
          : `- "${flat(q, 200)}": ${from.exact ? "word for word in" : "closest is"} ${line(db, from.said, now, 0).slice(2)}`,
      ),
    ),
    section(
      "Cards of theirs, with what they answered",
      [...cards.values()].map((i) => card(db, i, all, { now, named: names.has(i.id) })),
    ),
    section(
      "What they tapped yes or no on",
      theirTaps(db, { since: now - LATELY_MS, now, limit: 10 }),
    ),
  ].join("\n\n")
}
