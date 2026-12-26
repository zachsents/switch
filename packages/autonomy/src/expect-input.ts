// What autonomy_expect takes, read as one of two calls: set one, or drop one. Dec 26: 74 of a day's
// 128 failed calls were drops, refused for want of a `what` they had no use for ({id, drop: true}),
// or for naming the one to drop in `drop` itself ({drop: "<id>"}). A drop needs only what names it;
// setting one still needs its space and `what`.
import { Bypass, ItemId, Query, SpaceId } from "@switch/brain"
import { Schema } from "effect"

export const ExpectGiven = Schema.Struct({
  space: Schema.optionalKey(
    SpaceId.annotate({
      description: "Where it's filed. Needed to set one, not to drop one by id.",
    }),
  ),
  /** One already set (as listed), to move or drop: Switchboard's `{id, …}` and `{id, retired}`. */
  id: Schema.optionalKey(
    Schema.String.annotate({
      description: "One already set, to move or drop; or a name for a new one.",
    }),
  ),
  what: Schema.optionalKey(
    Schema.String.annotate({
      description: "What to do when it comes. Needed to set one, not to drop one by id.",
    }),
  ),
  /** Epoch ms, minutes from now (a small number), a duration ("90m", "2h", "3d"), or an ISO time with its offset (due.ts). */
  by: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  source: Schema.optionalKey(Schema.String),
  otherwise: Schema.optionalKey(Schema.String),
  when: Schema.optionalKey(Query),
  item: Schema.optionalKey(ItemId),
  check: Schema.optionalKey(Query),
  drop: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.String]).annotate({
      description: "true with id (or its what), or the id itself: cancels it. Nothing else needed.",
    }),
  ),
  /** Why a check that refused it is wrong this time (brain's bypass.ts). */
  bypass: Bypass,
})
export type ExpectGiven = typeof ExpectGiven.Type

/** One to set: what it's for and where, given. */
export type ExpectInput = ExpectGiven & { readonly space: SpaceId; readonly what: string }

/** One to drop, by its id, or else the `what` it was set with. */
export interface Dropping {
  readonly id: string | null
  readonly what: string | null
}

const HOW = 'To cancel one, give its id and drop: {"id": "<id>", "drop": true}.'

const named = (s: string | undefined) => (s === undefined || s.trim() === "" ? null : s.trim())

const dropOf = (given: ExpectGiven, drop: string | true): Dropping | Error => {
  if (drop === true) {
    const id = named(given.id)
    // As it was given: an id made from a `what` is made from every character of it.
    const what = named(given.what) === null ? null : (given.what ?? null)
    return id === null && what === null ? new Error(`Say which to drop. ${HOW}`) : { id, what }
  }
  if (given.id !== undefined && given.id !== drop) {
    return new Error(`drop names ${drop} and id ${given.id}: drop one a call. ${HOW}`)
  }
  // Set with what it takes the place of named in `drop`: dropping alone would lose the new wait.
  const sets = (["when", "item", "by", "check"] as const).filter((k) => given[k] !== undefined)
  return sets.length > 0
    ? new Error(
        `drop only cancels, and this gives ${sets.join(", ")} too. Drop ${drop} in a call of its own, or give its id without drop to replace it with this.`,
      )
    : { id: drop, what: null }
}

/** The call as it was meant, or an Error that says what to send. */
export const readExpect = (
  given: ExpectGiven,
): { readonly drop: Dropping } | { readonly set: ExpectInput } | Error => {
  const said = typeof given.drop === "string" ? given.drop.trim() : given.drop
  const drop = said === "true" ? true : said
  if (drop === "" || drop === "false") {
    return new Error(`drop is true or the id to drop, not ${JSON.stringify(given.drop)}. ${HOW}`)
  }
  if (drop !== undefined && drop !== false) {
    const dropping = dropOf(given, drop)
    return dropping instanceof Error ? dropping : { drop: dropping }
  }
  const { space, what } = given
  if (space === undefined || what === undefined || what.trim() === "") {
    const missing = [
      ...(space === undefined ? ["space (where it's filed)"] : []),
      ...(what === undefined || what.trim() === "" ? ["what (what to do when it comes)"] : []),
    ]
    return new Error(
      `To set an expectation, give ${missing.join(" and ")}, with a when, an item, or by and its source. ${HOW}`,
    )
  }
  return { set: { ...given, space, what } }
}
