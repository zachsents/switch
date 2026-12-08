// Slack's Web API with a workspace's tokens: one call, its pages, and Slack's own rate limits waited
// out (Retry-After). A failure says the method and Slack's error, never a token or the words.
import { Effect } from "effect"

import { arr, parse, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"

const API = "https://slack.com/api/"
/** Waits for a rate limit at most this long before failing the call. */
const MAX_WAIT_MS = 60_000
/** How many times a rate-limited call goes again. */
const TRIES = 4

export class SlackError extends Error {
  override readonly name = "SlackError"
  readonly method: string
  /** Slack's own error code, like channel_not_found or invalid_auth. */
  readonly code: string
  constructor(method: string, code: string) {
    super(`${method} failed: ${code}`)
    this.method = method
    this.code = code
  }
}

/** A token that no longer works: the workspace must be connected again. */
export const isAuthError = (e: unknown) =>
  e instanceof SlackError &&
  ["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"].includes(
    e.code,
  )

export type Params = Readonly<Record<string, string | number | boolean | undefined>>

const formOf = (params: Params) => {
  const form = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) {
      form.set(k, String(v))
    }
  }
  return form
}

const sleep = async (ms: number) => {
  await Bun.sleep(ms)
}

/** One call, as a promise: rate limits waited out, Slack's errors thrown as SlackError. */
export const callAsync = async (token: string, method: string, params: Params = {}) => {
  // timer: a retry waits only Slack's own Retry-After or a short backoff, at most TRIES times
  for (let attempt = 1; ; attempt += 1) {
    let res: Response
    try {
      res = await fetch(API + method, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: formOf(params),
        signal: AbortSignal.timeout(30_000),
      })
    } catch (error) {
      if (attempt >= TRIES) {
        throw new SlackError(method, error instanceof Error ? error.message : "unreachable")
      }
      await sleep(1000 * attempt)
      continue
    }
    if (res.status === 429 && attempt < TRIES) {
      const after = Number(res.headers.get("retry-after") ?? "1")
      await sleep(Math.min(MAX_WAIT_MS, Math.max(1, after) * 1000))
      continue
    }
    const body = rec(parse(await res.text()))
    if (body.ok !== true) {
      const code = str(body.error) || `HTTP ${String(res.status)}`
      console.error(
        `slack ${method}: ${code} (HTTP ${String(res.status)}, request ${res.headers.get("x-slack-req-id") ?? "?"})`,
      )
      throw new SlackError(method, code)
    }
    return body
  }
}

/** One call. */
export const call = (token: string, method: string, params: Params = {}) =>
  Effect.tryPromise({
    try: async () => await callAsync(token, method, params),
    catch: (e) => (e instanceof SlackError ? e : new SlackError(method, String(e))),
  })

/** Every page of a cursor-paged call, its `key` array joined, up to `max` items. */
export const pagesAsync = async (
  token: string,
  method: string,
  key: string,
  params: Params = {},
  max = 5000,
) => {
  const all: Raw[] = []
  let cursor = ""
  do {
    const body = await callAsync(token, method, {
      limit: 200,
      ...params,
      ...(cursor !== "" && { cursor }),
    })
    all.push(...arr(body[key]))
    cursor = str(rec(body.response_metadata).next_cursor)
  } while (cursor !== "" && all.length < max)
  return all
}

export const pages = (
  token: string,
  method: string,
  key: string,
  params: Params = {},
  max = 5000,
) =>
  Effect.tryPromise({
    try: async () => await pagesAsync(token, method, key, params, max),
    catch: (e) => (e instanceof SlackError ? e : new SlackError(method, String(e))),
  })

/** A Slack file's bytes, read with the workspace's token. */
export const fileBytes = (token: string, url: string) =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
      const type = res.headers.get("content-type") ?? ""
      if (!res.ok || type.startsWith("text/html")) {
        throw new Error(`HTTP ${String(res.status)}`)
      }
      return new Uint8Array(await res.arrayBuffer())
    },
    catch: (e) => new SlackError("files.download", e instanceof Error ? e.message : String(e)),
  })

/** Uploads bytes as a file through Slack's external upload, shared in `channel` with words. */
export const upload = (
  token: string,
  file: { readonly name: string; readonly bytes: Uint8Array; readonly title?: string },
) =>
  Effect.gen(function* uploading() {
    const got = yield* call(token, "files.getUploadURLExternal", {
      filename: file.name,
      length: file.bytes.length,
    })
    const url = str(got.upload_url)
    const id = str(got.file_id)
    yield* Effect.tryPromise({
      try: async () => {
        const res = await fetch(url, { method: "POST", body: file.bytes })
        if (!res.ok) {
          throw new Error(`HTTP ${String(res.status)}`)
        }
      },
      catch: (e) => new SlackError("files.upload", e instanceof Error ? e.message : String(e)),
    })
    return { id, title: file.title ?? file.name }
  })
