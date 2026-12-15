// Who each sender is, asked of Contacts, wherever it runs: its `owners` tool maps each phone, email
// and handle exactly one person holds to their id. Contacts keeps people on its own machine, which
// needn't be the core's, so the inbox asks it rather than reading its file. Kept a minute, so a
// client's recall doesn't ask again for each call.
//
// Contacts answers in milliseconds once it's linked; linking is what takes time. After the core
// restarts, every host links again and Contacts comes back seconds later (Dec 14: 11 s after the
// core listened, while a client's inbox asked at once). So a lookup waits for Contacts to link as
// any call does, and only its answer is held to a few seconds.
import { Context, Effect, Exit, Layer, Option, Schema } from "effect"

import { keyString, stranger } from "./contacts.ts"
import type { Person } from "./contacts.ts"
import type { Sender } from "switch-ext-kit"

/** How the core reaches an extension's tools, once the gateway is up. */
export interface Reach {
  /** A tool called for the core: its structured result; it throws when the tool fails. */
  readonly call: (name: string, args: Record<string, unknown>) => Promise<unknown>
  /** Whether a tool's app is linked, waited for while it links again (the gateway's `linked`). */
  readonly linked: (name: string) => Promise<boolean>
  /** Whether a tool's app is linked now. */
  readonly linkedNow: (name: string) => boolean
}

const OWNERS = "contacts_owners"

export interface Directory {
  readonly owners: ReadonlyMap<string, string>
  readonly names: ReadonlyMap<string, readonly string[]>
  readonly shared: ReadonlySet<string>
}

/** No one linked: what a look that can't wait for Contacts reads by while it's away. */
export const noOne: Directory = { owners: new Map(), names: new Map(), shared: new Set() }

export const ownerOf = (d: Directory, s: Sender) => {
  const key = keyString(s)
  if (key === null || s.me === true) {
    return null
  }
  const id = d.owners.get(key)
  return id !== undefined && (s.person === undefined || s.person === id) ? id : null
}

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}'-]+/u)
    .filter(Boolean)

export const candidates = (d: Directory, who: string): readonly Person[] => {
  const q = who.trim()
  const ids = new Set<string>()
  const raw = stranger(q)
  if (d.names.has(q)) {
    ids.add(q)
  } else if (raw !== null || q.startsWith("@")) {
    for (const [key, id] of d.owners) {
      if (
        raw?.keys.includes(key) === true ||
        (q.startsWith("@") &&
          key.startsWith("handle:") &&
          key.endsWith(`:${q.slice(1).toLowerCase()}`))
      ) {
        ids.add(id)
      }
    }
  } else {
    const want = words(q)
    const exact: string[] = []
    for (const [id, names] of d.names) {
      const tokens = names.flatMap(words)
      if (want.length > 0 && want.every((w) => tokens.some((t) => t.startsWith(w)))) {
        ids.add(id)
        if (names.some((name) => words(name).join(" ") === want.join(" "))) {
          exact.push(id)
        }
      }
    }
    if (exact.length === 1 && exact[0] !== undefined) {
      ids.clear()
      ids.add(exact[0])
    }
  }
  return [...ids].slice(0, 8).map((id) => {
    const keys = [...d.owners].filter(([, owner]) => owner === id).map(([key]) => key)
    const handles = keys.map((key) => key.slice(key.indexOf(":") + 1))
    return { id, name: d.names.get(id)?.[0] ?? handles[0] ?? id, keys, handles }
  })
}

const decodeOwners = Schema.decodeUnknownOption(
  Schema.Struct({
    owners: Schema.Record(Schema.String, Schema.String),
    names: Schema.Record(Schema.String, Schema.Array(Schema.String)),
    shared: Schema.Array(Schema.String),
  }),
)

// What Contacts answered before it named people: only the owners. A deploy swaps the core before
// the extensions it updates, so for a moment the new core asks a Contacts that answers this way.
const decodeBare = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String))

const directoryOf = (result: unknown) => {
  const decoded = decodeOwners(result)
  if (decoded._tag === "Some") {
    return decoded
  }
  const bare = decodeBare(result)
  return bare._tag === "Some"
    ? Option.some({ owners: bare.value, names: {}, shared: [] })
    : Option.none()
}

export class ContactOwners extends Context.Service<
  ContactOwners,
  {
    /** The gateway's way to reach an extension's tools, once it's up. */
    readonly from: (reach: Reach) => void
    /** Each sender key (`keyString`'s) held by one live person in Contacts, to their id. */
    readonly owners: Effect.Effect<Directory, Error>
    /**
     * The same without waiting for Contacts to link: what ingestion enriches by, which mustn't
     * hold events while Contacts is away (the inbox links those senders once it's back).
     */
    readonly ownersNow: Effect.Effect<Directory, Error>
  }
>()("switch/ContactOwners") {
  static readonly layer = Layer.effect(
    ContactOwners,
    Effect.gen(function* directory() {
      let reach: Reach | null = null
      const lookup = Effect.gen(function* owning() {
        const asking = reach
        if (asking === null) {
          return yield* Effect.fail(new Error("Contacts isn't reachable yet"))
        }
        const result = yield* Effect.tryPromise({
          try: async () => await asking.call(OWNERS, {}),
          catch: (error) => new Error(`Contacts' owners failed: ${String(error)}`),
        }).pipe(Effect.timeout("5 seconds"))
        const decoded = directoryOf(result)
        if (decoded._tag === "None") {
          return yield* Effect.fail(
            new Error("Contacts' owners answered in a shape it doesn't know"),
          )
        }
        const owners = new Map(Object.entries(decoded.value.owners))
        return {
          owners,
          names: new Map(Object.entries(decoded.value.names)),
          shared: new Set(decoded.value.shared),
        }
      }).pipe(Effect.tapError((reason) => Effect.logError("Contacts lookup failed", reason)))
      const cached = yield* Effect.cachedWithTTL(lookup, (exit) =>
        Exit.isSuccess(exit) ? "1 minute" : "5 seconds",
      )
      const unlinked = Effect.fail(new Error("Contacts isn't linked"))
      const owners = Effect.gen(function* linking() {
        const asking = reach
        if (asking === null) {
          return yield* cached
        }
        const linked = yield* Effect.promise(async () => await asking.linked(OWNERS))
        return linked
          ? yield* cached
          : yield* unlinked.pipe(
              Effect.tapError((reason) => Effect.logError("Contacts lookup failed", reason)),
            )
      })
      const ownersNow = Effect.suspend(() =>
        reach === null || reach.linkedNow(OWNERS) ? cached : unlinked,
      )
      return {
        from: (r: Reach) => {
          reach = r
        },
        owners,
        ownersNow,
      }
    }),
  )
}
