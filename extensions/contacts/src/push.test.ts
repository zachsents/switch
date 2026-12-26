import { describe, expect, test } from "bun:test"

import type { Field } from "./model.ts"
import { reachesBooks } from "./push.ts"

const has = (kind: Field["kind"], value: string, label?: string): Field => ({
  id: `${kind}-${value}`,
  kind,
  value,
  ...(label === undefined ? {} : { label }),
  source: "imessage",
  confidence: 1,
  user: false,
  at: 0,
})

const reaches = (added: Field[], removed: Field[]) =>
  reachesBooks("contacts.person_updated", { id: "p", added, removed, batch: "b", reason: "r" })

describe("reachesBooks", () => {
  test("a later message from someone who has written before reaches no book", () => {
    expect(
      reaches([has("last_contact", "2", "messaged")], [has("last_contact", "1", "messaged")]),
    ).toBe(false)
  })

  test("a first message may get them a card", () => {
    expect(reaches([has("last_contact", "2", "messaged")], [has("last_contact", "1")])).toBe(true)
    expect(reaches([has("last_contact", "2", "messaged")], [])).toBe(true)
  })

  test("anything a card holds does, added or taken out", () => {
    const seen = has("last_contact", "2", "messaged")
    expect(reaches([seen, has("email", "a@x.com")], [seen])).toBe(true)
    expect(reaches([], [has("phone", "+15550100")])).toBe(true)
  })

  test("so does any other event", () => {
    expect(reachesBooks("contacts.person_merged", {})).toBe(true)
  })
})
