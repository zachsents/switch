// A sign-in's one code card. A repeat challenge for the same site and account takes over the card
// the last one opened instead of stacking another; a code that came, or a sign-in found already
// verified, closes it; and a restart closes what the last run left open, since its sealed key went
// with it and no answer to it could be opened. The cards open are kept in the extension's folder,
// so a run knows the ones before it.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import { writeFileAtomic } from "switch-ext-kit"

export const CARDS_FILE = "challenges.json"

/** A code card in the user's queue, by the sign-in it's for (`cardKey`). */
export interface Card {
  readonly key: string
  readonly item: string
  readonly at: number
}

const isCard = (value: unknown): value is Card =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "key") === "string" &&
  typeof Reflect.get(value, "item") === "string" &&
  typeof Reflect.get(value, "at") === "number"

/** One sign-in: its site's host and its account. */
export const cardKey = (site: string, account: string): string =>
  `${site.trim().toLowerCase()} ${account.trim().toLowerCase()}`

/** The cards open, as last written; none when the file is missing or unreadable. */
export const readCards = (file = CARDS_FILE): Card[] => {
  const where = path.resolve(file)
  if (!existsSync(where)) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(where, "utf-8"))
    const cards: unknown =
      typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "cards") : null
    return Array.isArray(cards) ? cards.filter(isCard) : []
  } catch {
    return []
  }
}

const writeCards = (cards: readonly Card[], file: string): void => {
  writeFileAtomic(path.resolve(file), JSON.stringify({ cards }))
}

/** Records a sign-in's card, in place of any it had before. */
export const rememberCard = (card: Card, file = CARDS_FILE): void => {
  writeCards([...readCards(file).filter((c) => c.key !== card.key), card], file)
}

/** Forgets a card once it's closed. */
export const forgetCard = (item: string, file = CARDS_FILE): void => {
  const cards = readCards(file)
  if (cards.some((c) => c.item === item)) {
    writeCards(
      cards.filter((c) => c.item !== item),
      file,
    )
  }
}
