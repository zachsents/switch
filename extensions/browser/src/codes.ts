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

/** How far back a source may be asked (ms): each refuses more than 10 minutes. */
const FURTHEST = 9.5 * 60_000

/** What a look came to: the code, or why each source had none, in counts and never a message's words. */
export interface Found {
  readonly code: string | null
  readonly looked: Readonly<Record<string, string>>
}

/** A source's own reason for having no code, like "listed 2, no_code 2" (mail was there, unread). */
const reasonOf = (answer: Json): string => {
  const counts = isJson(answer.checked)
    ? Object.entries(answer.checked).flatMap(([k, v]) =>
        /^[a-z_]+$/u.test(k) && typeof v === "number" ? [`${k} ${v}`] : [],
      )
    : []
  return counts.length > 0 ? counts.join(", ") : "none came"
}

interface Find {
  readonly sources: readonly CodeSource[]
  /** Epoch ms: only codes that came after it. */
  readonly since: number
  /** How long to keep looking (ms; 0 looks once). */
  readonly wait?: number
  /** How often to look (ms). */
  readonly every?: number
  /** Whether to go on looking; asked before each look. */
  readonly going?: () => boolean
  readonly caller?: Caller
  readonly sleep?: (ms: number) => Promise<unknown>
}

/** The first fresh code any source has, looking again until `wait` is up; else why there was none. */
export const findCode = async ({
  sources,
  since,
  wait = CODE_WAIT,
  every = EVERY,
  going = () => true,
  caller = call,
  sleep = Bun.sleep,
}: Find): Promise<Found> => {
  const until = Date.now() + wait
  let looked: Record<string, string> = {}
  // gap-filler: a code arrives in another extension (texts, Gmail) and an extension has no subscription
  // to another's events, only its tools; a bounded wait (`wait`), asked every `every`.
  while (going()) {
    const from = Math.max(since, Date.now() - FURTHEST)
    // A source failing (its Mac asleep, no Messages there) means the others; it's said, never its error.
    const answers = await Promise.all(
      sources.map(async (s) => {
        const answer = await caller(s.app, s.tool, { ...s.input, since: from }).catch(() => null)
        return { app: s.app, answer }
      }),
    )
    looked = {}
    for (const { app, answer } of answers) {
      const code =
        answer?.found === true && typeof answer.code === "string" ? answer.code.trim() : ""
      if (/^[a-z0-9]{4,10}$/iu.test(code)) {
        return { code, looked: {} }
      }
      if (answer !== null && answer.internal === true) {
        continue
      }
      const why = answer === null ? "didn't answer" : reasonOf(answer)
      const before = looked[app]
      looked[app] = before === undefined || before === why ? why : `${before}; ${why}`
    }
    if (Date.now() + every > until) {
      break
    }
    await sleep(every)
  }
  return { code: null, looked }
}

/** Why a look found nothing, a source at a time: "google: listed 2, no_code 2; macos-mini: none came". */
export const lookedSaid = (looked: Found["looked"]): string =>
  Object.entries(looked)
    .map(([app, why]) => `${app}: ${why}`)
    .join("; ")

/** A site's code from the user's texts or email: every Mac and Gmail account, for up to `wait`. */
export const siteCode = async (site: string, since: number, wait = CODE_WAIT): Promise<Found> => {
  const macs = await macApps().catch((): string[] => [])
  return await findCode({ sources: siteSources(site, macs), since, wait })
}
