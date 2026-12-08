// One-time sign-in codes a site texts or emails, found by the sign-in itself: every Mac's Messages
// (the macos extension's authentication_code, so whichever Mac is signed in to iMessage answers) and
// every connected Gmail account (the google extension's). The code goes from that source straight into
// the page; it never comes back in a result.
import { isJson } from "./chrome.ts"
import type { Json } from "./chrome.ts"

/** One installed private code adapter and what it's asked. */
export interface CodeSource {
  readonly app: string
  readonly tool: string
  readonly input: Json
}

/** Calls one app's tool over Switch's authenticated local transport. */
export type Caller = (app: string, name: string, args: Json) => Promise<Json>

/** How long a sign-in waits for a texted or emailed code to come (ms). */
export const CODE_WAIT = 90_000
/** How often it looks again meanwhile (ms). */
const EVERY = 3000

const base = () => process.env.SWITCH_URL ?? "http://127.0.0.1:4871"
const auth = (): Record<string, string> =>
  process.env.SWITCH_TOKEN === undefined
    ? {}
    : { authorization: `Bearer ${process.env.SWITCH_TOKEN}` }

/** Authenticated local transport; errors never include another service's response body. */
export const call: Caller = async (app, name, args) => {
  if (!/^[a-z0-9-]+$/u.test(app) || !/^[a-z0-9_]+$/u.test(name)) {
    throw new Error("Invalid authentication source")
  }
  const response = await fetch(`${base()}/widgets/${app}/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth() },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(30_000),
  })
  const result: unknown = await response.json()
  if (!response.ok || !isJson(result) || result.isError === true) {
    throw new Error("Authentication source unavailable")
  }
  if (isJson(result.structuredContent)) {
    return result.structuredContent
  }
  const content = Array.isArray(result.content) ? result.content : []
  const first: unknown = content[0]
  if (!isJson(first) || typeof first.text !== "string") {
    throw new Error("Invalid authentication response")
  }
  const value: unknown = JSON.parse(first.text)
  if (!isJson(value)) {
    throw new Error("Invalid authentication response")
  }
  return value
}

/** Every Mac's own extension (`macos-<machine>`), from the widgets each one offers. */
export const macApps = async (): Promise<string[]> => {
  const response = await fetch(`${base()}/widgets`, {
    headers: auth(),
    signal: AbortSignal.timeout(10_000),
  })
  const list: unknown = await response.json()
  const apps = (Array.isArray(list) ? list : []).flatMap((w) =>
    isJson(w) && typeof w.app === "string" && /^macos-[a-z0-9-]+$/u.test(w.app) ? [w.app] : [],
  )
  return [...new Set(apps)]
}

/** Where a site's codes come from: every Mac's Messages and every Gmail account, by its domain. */
export const siteSources = (site: string, macs: readonly string[]): CodeSource[] => [
  { app: "google", tool: "authentication_code", input: { site } },
  ...macs.map((app) => ({ app, tool: "authentication_code", input: { site } })),
]

interface Find {
  readonly sources: readonly CodeSource[]
  /** Epoch ms: only codes that came after it. */
  readonly since: number
  /** How long to keep looking (ms; 0 looks once). */
  readonly wait?: number
  readonly caller?: Caller
  readonly sleep?: (ms: number) => Promise<unknown>
}

/** The first fresh code any source has, looking again until `wait` is up; null if none came. */
export const findCode = async ({
  sources,
  since,
  wait = CODE_WAIT,
  caller = call,
  sleep = Bun.sleep,
}: Find): Promise<string | null> => {
  const until = Date.now() + wait
  // gap-filler: a code arrives in another extension (texts, Gmail) and an extension has no subscription
  // to another's events, only its tools; a bounded wait (`wait`), asked every EVERY.
  for (;;) {
    // A source failing (its Mac asleep, no Messages there) means the others, never its error.
    const answers = await Promise.all(
      sources.map(
        async (s) => await caller(s.app, s.tool, { ...s.input, since }).catch(() => null),
      ),
    )
    for (const answer of answers) {
      if (answer?.found === true && typeof answer.code === "string") {
        const code = answer.code.trim()
        if (/^[a-z0-9]{4,10}$/iu.test(code)) {
          return code
        }
      }
    }
    if (Date.now() + EVERY > until) {
      return null
    }
    await sleep(EVERY)
  }
}

/** A site's code from the user's texts or email: every Mac and Gmail account, for up to `wait`. */
export const siteCode = async (
  site: string,
  since: number,
  wait = CODE_WAIT,
): Promise<string | null> => {
  const macs = await macApps().catch((): string[] => [])
  return await findCode({ sources: siteSources(site, macs), since, wait })
}
