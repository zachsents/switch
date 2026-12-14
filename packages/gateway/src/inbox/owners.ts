// Who each sender is, asked of Contacts, wherever it runs: its `owners` tool maps each phone, email
// and handle exactly one person holds to their id. Contacts keeps people on its own machine, which
// needn't be the core's, so the inbox asks it rather than reading its file. Kept a minute, so a
// client's recall doesn't ask again for each call.
import { Context, Effect, Layer, Schema } from "effect"

/** An extension's tool, called for the core: its structured result; it throws when the tool fails. */
type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>

const FRESH_MS = 60_000

const decodeOwners = Schema.decodeUnknownOption(
  Schema.Struct({ owners: Schema.Record(Schema.String, Schema.String) }),
)

export class ContactOwners extends Context.Service<
  ContactOwners,
  {
    /** The gateway's way to call an extension's tool, once it's up. */
    readonly from: (call: Call) => void
    /** Each sender key (`keyString`'s) held by one live person in Contacts, to their id. */
    readonly owners: Effect.Effect<ReadonlyMap<string, string>, Error>
  }
>()("switch/ContactOwners") {
  static readonly layer = Layer.sync(ContactOwners, () => {
    let call: Call | null = null
    let kept: { readonly at: number; readonly owners: ReadonlyMap<string, string> } | null = null
    return {
      from: (c) => {
        call = c
      },
      owners: Effect.gen(function* owning() {
        if (kept !== null && Date.now() - kept.at < FRESH_MS) {
          return kept.owners
        }
        const asking = call
        if (asking === null) {
          return yield* Effect.fail(new Error("Contacts isn't reachable yet"))
        }
        const result = yield* Effect.tryPromise({
          try: async () => await asking("contacts_owners", {}),
          catch: (error) => new Error(`Contacts' owners failed: ${String(error)}`),
        })
        const decoded = decodeOwners(result)
        if (decoded._tag === "None") {
          return yield* Effect.fail(
            new Error("Contacts' owners answered in a shape it doesn't know"),
          )
        }
        const owners = new Map(Object.entries(decoded.value.owners))
        kept = { at: Date.now(), owners }
        return owners
      }),
    }
  })
}
