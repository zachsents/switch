// Google's push channels, kept in channels.json in the extension's folder: one per calendar (its
// events) and one per account (its list of calendars), each posting to the webhook address the core
// gave this extension, with a secret token Google sends back on every post.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { writeFileAtomic } from "switch-ext-kit"

const kept = Schema.Struct({
  id: Schema.String,
  resourceId: Schema.String,
  expiration: Schema.Finite,
  account: Schema.String,
  address: Schema.String,
  /** Google won't push for it (a holidays or a read-only shared calendar): tried again at expiration. */
  unsupported: Schema.optionalKey(Schema.Boolean),
})
export type Kept = typeof kept.Type

const file = Schema.Struct({
  secret: Schema.String,
  channels: Schema.Record(Schema.String, kept),
})
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(file))

export const openChannels = (dir: string) => {
  const at = path.join(dir, "channels.json")
  const read = existsSync(at) ? decode(readFileSync(at, "utf-8")) : null
  const had = read?._tag === "Some" ? read.value : null
  const secret = had?.secret ?? crypto.randomUUID().replaceAll("-", "")
  /** By key: a calendar's id, or `list:<account>`. */
  const channels = new Map<string, Kept>(Object.entries(had?.channels ?? {}))
  const save = () => {
    writeFileAtomic(at, JSON.stringify({ secret, channels: Object.fromEntries(channels) }))
  }
  return {
    secret,
    channels,
    save,
    /** The key a channel's id is kept under. */
    keyOf: (id: string) => [...channels].find(([, c]) => c.id === id)?.[0] ?? null,
  }
}
