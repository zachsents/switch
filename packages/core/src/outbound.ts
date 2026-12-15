// Who sent what comes in: every event with a sender gets its Contacts link before it lands. What
// leaves in the user's name is the outbound gate's (asks.ts).
import type { Incoming } from "@switch/brain"
import { ContactOwners, ownerOf } from "@switch/gateway"
import { isJson, isSender } from "switch-ext-kit"
import { Effect } from "effect"

/** Links an event's sender to Contacts by phone, email or handle. */
export const enrich = Effect.gen(function* enriching() {
  const contacts = yield* ContactOwners
  return (e: Incoming) => {
    const p = e.payload
    if (
      !isJson(p) ||
      !isSender(p.sender) ||
      p.sender.person !== undefined ||
      p.sender.me === true
    ) {
      return Effect.succeed(e)
    }
    const { sender } = p
    // Lookup failures are logged once per failed refresh. Never stop ingestion, nor wait for
    // Contacts to link: the inbox resolves unlinked messages again when Contacts returns.
    return contacts.ownersNow.pipe(
      Effect.map((directory) => {
        const person = ownerOf(directory, sender)
        return person === null ? e : { ...e, payload: { ...p, sender: { ...sender, person } } }
      }),
      Effect.catch(() => Effect.succeed(e)),
    )
  }
})
