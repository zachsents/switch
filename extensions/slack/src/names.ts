// Who and where, per workspace: its people (with their emails, so a sender resolves to a contact)
// and the conversations the user is in, read once and again when something new turns up.
import { Effect, Option } from "effect"

import { call, pages } from "./api.ts"
import { first, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"
import type { Workspace } from "./store.ts"

/** How long a workspace's people are trusted before they're read again. */
const PEOPLE_FOR = 6 * 60 * 60_000

export interface Person {
  readonly id: string
  readonly name: string
  readonly handle: string
  readonly email?: string
  readonly title?: string
  readonly tz?: string
  readonly bot?: boolean
  readonly deleted?: boolean
}

export type Kind = "channel" | "private" | "dm" | "group"

export interface Conv {
  readonly id: string
  readonly name: string
  readonly kind: Kind
  /** A DM's other person. */
  readonly user?: string
}

interface Directory {
  peopleAt: number
  people: Map<string, Person>
  convsAt: number
  convs: Map<string, Conv>
}

const directories = new Map<string, Directory>()

const dir = (team: string) => {
  let d = directories.get(team)
  if (d === undefined) {
    d = { peopleAt: 0, people: new Map(), convsAt: 0, convs: new Map() }
    directories.set(team, d)
  }
  return d
}

export const personOf = (u: Raw): Person => {
  const p = rec(u.profile)
  const email = str(p.email).toLowerCase()
  return {
    id: str(u.id),
    name: first(str(p.real_name), str(p.display_name), str(u.real_name), str(u.name)),
    handle: str(u.name),
    ...(email !== "" && { email }),
    ...(str(p.title) !== "" && { title: str(p.title) }),
    ...(str(u.tz) !== "" && { tz: str(u.tz) }),
    ...((u.is_bot === true || str(u.id) === "USLACKBOT") && { bot: true }),
    ...(u.deleted === true && { deleted: true }),
  }
}

/** Everyone in the workspace, read again once stale or when `fresh`. */
export const people = (w: Workspace, fresh = false) =>
  Effect.gen(function* reading() {
    const d = dir(w.team)
    if (fresh || d.people.size === 0 || Date.now() - d.peopleAt > PEOPLE_FOR) {
      const members = yield* pages(w.userToken, "users.list", "members")
      d.people = new Map(members.map((u) => [str(u.id), personOf(u)]))
      d.peopleAt = Date.now()
    }
    return d.people
  })

/** One person, read alone when they're new since the list was read. */
export const person = (w: Workspace, id: string) =>
  Effect.gen(function* finding() {
    const all = yield* people(w)
    const known = all.get(id)
    if (known !== undefined || id === "" || !/^[UW]/u.test(id)) {
      return known
    }
    const got = yield* Effect.result(call(w.userToken, "users.info", { user: id }))
    const p = got._tag === "Failure" ? undefined : personOf(rec(got.success.user))
    if (p !== undefined) {
      all.set(id, p)
    }
    return p
  })

const kindOf = (c: Raw): Kind => {
  if (c.is_im === true) {
    return "dm"
  }
  if (c.is_mpim === true) {
    return "group"
  }
  return c.is_private === true || c.is_group === true ? "private" : "channel"
}

const convOf = (c: Raw, all: ReadonlyMap<string, Person>): Conv => {
  const kind = kindOf(c)
  const id = str(c.id)
  if (kind === "dm") {
    const user = str(c.user)
    return { id, name: all.get(user)?.name ?? user, kind, user }
  }
  if (kind === "group") {
    // mpdm-alice--bob--carol-1: the names Slack gives it, else its purpose.
    const names = str(c.name)
      .replace(/^mpdm-/u, "")
      .replace(/-\d+$/u, "")
      .split("--")
      .filter((x) => x !== "")
    const byHandle = new Map([...all.values()].map((p) => [p.handle, p.name]))
    return {
      id,
      name: names.map((h) => byHandle.get(h) ?? h).join(", ") || str(rec(c.purpose).value),
      kind,
    }
  }
  return { id, name: str(c.name), kind }
}

/** The conversations the user is in: channels, private channels, DMs and group DMs. */
export const conversations = (w: Workspace, fresh = false) =>
  Effect.gen(function* reading() {
    const d = dir(w.team)
    if (fresh || d.convs.size === 0 || Date.now() - d.convsAt > PEOPLE_FOR) {
      const all = yield* people(w)
      const got = yield* pages(w.userToken, "users.conversations", "channels", {
        types: "public_channel,private_channel,mpim,im",
        exclude_archived: true,
      })
      d.convs = new Map(got.map((c) => [str(c.id), convOf(c, all)]))
      d.convsAt = Date.now()
    }
    return d.convs
  })

/** One conversation by its id, read alone when it isn't among the known ones. */
export const conversation = (w: Workspace, id: string) =>
  Effect.gen(function* finding() {
    const all = yield* conversations(w)
    const known = all.get(id)
    if (known !== undefined) {
      return known
    }
    const got = yield* call(w.userToken, "conversations.info", { channel: id })
    const c = convOf(rec(got.channel), yield* people(w))
    all.set(id, c)
    return c
  })

/** One conversation, or undefined when Slack won't say. */
export const maybeConversation = (w: Workspace, id: string) =>
  Effect.map(Effect.option(conversation(w, id)), Option.getOrUndefined)

/** Forgets a workspace's names, so they're read again. */
export const forget = (team: string) => {
  directories.delete(team)
}

export const whereOf = (c: Conv) => {
  switch (c.kind) {
    case "channel":
    case "private": {
      return `#${c.name}`
    }
    case "dm": {
      return `DM with ${c.name}`
    }
    case "group": {
      throw new Error('Not implemented yet: "group" case')
    }
    default: {
      return `group DM with ${c.name}`
    }
  }
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" }

/** Slack's markup as plain words: mentions by name, links by their words and address. */
export const plain = (
  text: string,
  who: ReadonlyMap<string, Person>,
  where: ReadonlyMap<string, Conv>,
) =>
  text
    .replaceAll(
      /<@(?<id>[UW][A-Z0-9]+)(?:\|[^>]*)?>/gu,
      (_, id: string) => `@${who.get(id)?.name ?? id}`,
    )
    .replaceAll(
      /<#(?<id>[CG][A-Z0-9]+)(?:\|(?<label>[^>]*))?>/gu,
      (_, id: string, label: string | undefined) =>
        `#${first(label ?? "", where.get(id)?.name ?? "", id)}`,
    )
    .replaceAll(/<!(?<who>here|channel|everyone)[^>]*>/gu, "@$<who>")
    .replaceAll(/<!subteam\^[A-Z0-9]+\|(?<team>[^>]*)>/gu, "$<team>")
    .replaceAll(/<!subteam\^[A-Z0-9]+>/gu, "@group")
    .replaceAll(/<(?<url>(?:https?|mailto):[^>|]+)\|(?<label>[^>]+)>/gu, "$<label> ($<url>)")
    .replaceAll(/<(?<url>(?:https?|mailto):[^>]+)>/gu, "$<url>")
    .replaceAll(/&(?:amp|lt|gt);/gu, (m) => ENTITIES[m] ?? m)

/** Words to post as written: Slack reads &, < and > as markup, and @Name as a mention. */
export const markup = (text: string, who: ReadonlyMap<string, Person>) => {
  const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  // @Full Name or @handle of someone in the workspace becomes a real mention, longest names first.
  const names = [...who.values()]
    .flatMap((p) =>
      p.deleted === true
        ? []
        : [
            [p.name, p.id],
            [p.handle, p.id],
          ],
    )
    .filter(([n]) => (n ?? "").length > 1)
    .toSorted((a, b) => (b[0] ?? "").length - (a[0] ?? "").length)
  let out = escaped.replaceAll(/@(?<who>here|channel|everyone)\b/gu, "<!$<who>>")
  for (const [n = "", id = ""] of names) {
    const at = `@${n}`
    if (out.includes(at)) {
      out = out.replaceAll(
        new RegExp(`${at.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\w.-])`, "gu"),
        `<@${id}>`,
      )
    }
  }
  return out
}
