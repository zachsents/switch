// Webhooks: a provider pushes an extension's events to the address the core gives it
// (`SWITCH_HOOK_URL`, served publicly at the core's `/in/<name>/<token>`), and the core hands each
// post to the extension's `webhook` tool as it came. A sense with a provider that pushes listens
// here instead of looking again on a clock. Shared code: an extension links this folder into its
// src (`ln -s ../../../packages/hooks/src hooks`), and its pack holds the file.
import { createHmac, timingSafeEqual } from "node:crypto"
import { Effect, Schema } from "effect"

import { tool } from "switch-ext-kit"
import type { Tool } from "switch-ext-kit"

/** One post, as the provider sent it: header names lowercased, the body as text. */
export interface Post {
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly query: Readonly<Record<string, string>>
  readonly body: string
}
const post: Schema.Codec<Post> = Schema.Struct({
  method: Schema.String,
  headers: Schema.Record(Schema.String, Schema.String),
  query: Schema.Record(Schema.String, Schema.String),
  body: Schema.String,
})

/** What goes back to the provider; 200 with no body when the handler gives nothing. */
export interface Reply {
  readonly status?: number
  readonly body?: string
  readonly headers?: Readonly<Record<string, string>>
}

/** This extension's public webhook address, null when the core has none (no `hooks.url`). */
export const hookUrl = (): string | null => {
  const url = process.env.SWITCH_HOOK_URL ?? ""
  return url === "" ? null : url
}

/** Whether `signature` is the hex (or `prefix`-led hex) HMAC-SHA256 of `body` under `secret`. */
export const signedBy = (secret: string, body: string, signature: string, prefix = ""): boolean => {
  const want = Buffer.from(prefix + createHmac("sha256", secret).update(body).digest("hex"))
  const got = Buffer.from(signature)
  return want.length === got.length && timingSafeEqual(want, got)
}

/**
 * The `webhook` tool the core calls with each post to this extension's address: only the user's
 * clients and the core call it (appOnly). A handler that fails answers the provider 500, so one that
 * retries sends it again.
 */
export const webhook = <E, R>(
  handle: (given: Post) => Effect.Effect<Reply | null, E, R>,
): Tool<R> =>
  tool(
    "webhook",
    {
      description: "A provider's event posted to this extension's webhook address.",
      appOnly: true,
      closed: true,
      input: post,
    },
    (given) =>
      Effect.map(handle(given), (reply) => ({
        status: reply?.status ?? 200,
        body: reply?.body ?? "OK",
        ...(reply?.headers !== undefined && { headers: reply.headers }),
      })),
  )
