// Who each sender is, asked of Contacts, wherever it runs: its `owners` tool maps each phone, email
// and handle exactly one person holds to their id. Contacts keeps people on its own machine, which
// needn't be the core's, so the inbox asks it rather than reading its file. Kept a minute, so a
// client's recall doesn't ask again for each call.
import { Context, Effect, Exit, Layer, Option, Schema } from "effect"

import { keyString, stranger } from "./contacts.ts"
import type { Person } from "./contacts.ts"
import type { Sender } from "switch-ext-kit"

/** An extension's tool, called for the core: its structured result; it throws when the tool fails. */
type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>

export interface Directory {
  readonly owners: ReadonlyMap<string, string>
  readonly names: ReadonlyMap<string, readonly string[]>
  readonly shared: ReadonlySet<string>
}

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
    /** The gateway's way to call an extension's tool, once it's up. */
    readonly from: (call: Call) => void
    /** Each sender key (`keyString`'s) held by one live person in Contacts, to their id. */
    readonly owners: Effect.Effect<Directory, Error>
  }
>()("switch/ContactOwners") {
  static readonly layer = Layer.effect(
    ContactOwners,
    Effect.gen(function* directory() {
      let call: Call | null = null
      const lookup = Effect.gen(function* owning() {
        const asking = call
        if (asking === null) {
          return yield* Effect.fail(new Error("Contacts isn't reachable yet"))
        }
        const result = yield* Effect.tryPromise({
          try: async () => await asking("contacts_owners", {}),
          catch: (error) => new Error(`Contacts' owners failed: ${String(error)}`),
        })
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
      }).pipe(
        Effect.timeout("5 seconds"),
        Effect.tapError((reason) => Effect.logError("Contacts lookup failed", reason)),
      )
      const owners = yield* Effect.cachedWithTTL(lookup, (exit) =>
        Exit.isSuccess(exit) ? "1 minute" : "5 seconds",
      )
      return {
        from: (c: Call) => {
          call = c
        },
        owners,
      }
    }),
  )
}
