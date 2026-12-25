// A fresh authentication challenge stays bound to one tab and field. Inbox/text adapters return
// codes only over authenticated internal HTTP; the public tool returns status, never their bodies.
import { Asks, openSealed, sealedKey, tool } from "switch-ext-kit"
import type { AsksShape } from "switch-ext-kit"
import { Effect, Schema } from "effect"

import { CallerError, failureOf } from "./caller-error.ts"
import { cardKey, forgetCard, readCards, rememberCard } from "./cards.ts"
import { isJson, reach } from "./chrome.ts"
import { watchForCode } from "./code-watch.ts"
import type { Applied } from "./code-watch.ts"
import { call, findCode, lookedSaid, macApps, siteSources } from "./codes.ts"
import type { Caller, CodeSource } from "./codes.ts"
import { session } from "./session.ts"
import { signIn } from "./signin.ts"
import { withTab } from "./tab.ts"
import type { Tab } from "./tab.ts"

const source = Schema.Struct({
  app: Schema.String,
  tool: Schema.Literal("authentication_code"),
  input: Schema.Record(Schema.String, Schema.Unknown),
})
const input = Schema.Struct({
  session: Schema.String,
  site: Schema.String,
  account: Schema.String,
  sources: Schema.optionalKey(Schema.Array(source)),
  verified: Schema.Struct({ urlPrefix: Schema.String, selector: Schema.String }),
})
type Input = typeof input.Type
interface Pending {
  readonly input: Input
  readonly since: number
  readonly field: number
  readonly fingerprint: string
  /** The card's sealed key pair, kept so a repeat challenge answers through the same card. */
  readonly key: string
  readonly secretKey: string
  readonly use: string
}
const pending = new Map<string, Pending>()
const expiries = new Map<string, ReturnType<typeof setTimeout>>()
/** How long a code card stays open for its answer (ms). */
const CARD_LIFE = 10 * 60_000

/** The watch each open card has, reading on for its code; one not here any more has stopped. */
const watches = new Map<string, symbol>()

/** A code a stopped watch had already taken from its source (each gives one once), for the next look. */
const kept = new Map<string, string>()
const KEPT = "kept"

/** Asks a source for a code, this sign-in's kept one among them. */
const caller =
  (card: string): Caller =>
  async (app, name, args) => {
    if (app !== KEPT) {
      return await call(app, name, args)
    }
    const code = kept.get(card)
    kept.delete(card)
    return code === undefined ? { found: false, internal: true } : { found: true, code }
  }

/** A card closed or moot: nothing of it is held any more. */
const drop = (item: string): void => {
  pending.delete(item)
  watches.delete(item)
  clearTimeout(expiries.get(item))
  expiries.delete(item)
  forgetCard(item)
}

/** Closes a sign-in's open cards: answered by a code that came, or moot. */
const settle = async (
  asks: AsksShape,
  key: string,
  status: "done" | "dismissed",
): Promise<void> => {
  for (const card of readCards().filter((c) => c.key === key)) {
    drop(card.item)
    await Effect.runPromise(asks.close(card.item, status)).catch(() => null)
  }
}

/** Closes a card once its time is up, unless a repeat challenge took it over meanwhile. */
const expire = (asks: AsksShape, item: string): void => {
  clearTimeout(expiries.get(item))
  const timer = setTimeout(() => {
    drop(item)
    void Effect.runPromise(asks.close(item, "dismissed")).catch(() => null)
  }, CARD_LIFE)
  timer.unref()
  expiries.set(item, timer)
}

/** On start: closes the cards a run before this one left open; their keys went with it. */
export const closeLeftCards = Effect.gen(function* closing() {
  const asks = yield* Asks
  for (const card of readCards().filter((c) => !pending.has(c.item))) {
    yield* asks.close(card.item, "dismissed").pipe(
      Effect.andThen(
        Effect.sync(() => {
          forgetCard(card.item)
        }),
      ),
      Effect.ignore,
    )
  }
})

/** A site as its host, given as one (cloud.example.com) or as its address (https://cloud.example.com/login). */
export const siteHost = (site: string): string => {
  const given = site.trim().toLowerCase()
  if (!given.includes("://")) {
    return given.replace(/[/:].*$/u, "")
  }
  const url = URL.parse(given)
  if (url === null || url.protocol !== "https:") {
    throw new CallerError("site is the sign-in's HTTPS host, like cloud.example.com")
  }
  return url.hostname
}

/** Actual authenticated page evidence, independent of whether a code field disappeared. */
const verified = async (tab: Tab, expected: Input["verified"]): Promise<boolean> => {
  const prefix = new URL(expected.urlPrefix)
  if (
    prefix.protocol !== "https:" ||
    prefix.search ||
    prefix.hash ||
    prefix.username ||
    prefix.password ||
    !expected.selector
  ) {
    throw new CallerError(
      "verified needs an https urlPrefix (no query, hash or credentials) and a selector",
    )
  }
  return (
    (await tab.script(
      `(() => {
    const prefix = new URL(${JSON.stringify(prefix.href)});
    const matches = location.origin === prefix.origin && location.pathname.startsWith(prefix.pathname);
    const element = document.querySelector(${JSON.stringify(expected.selector)});
    return matches && !!element && element.getClientRects().length > 0;
  })()`,
      10_000,
    )) === true
  )
}

/** A challenge is usable only on its original HTTPS host, original code field and time window. */
const bound = async (tab: Tab, held: Pending): Promise<void> => {
  if (Date.now() - held.since > 10 * 60_000) {
    throw new Error("Code expired. Retry sign-in.")
  }
  const info = await tab.info()
  const page = new URL(info.url)
  if (page.protocol !== "https:" || page.hostname !== held.input.site) {
    throw new Error("Sign-in page changed. Retry sign-in.")
  }
  const fields = await tab.page("signin()")
  if (
    !Array.isArray(fields) ||
    !fields.some(
      (field) =>
        isJson(field) &&
        field.kind === "code" &&
        field.n === held.field &&
        field.fp === held.fingerprint,
    )
  ) {
    throw new Error("Code field changed. Retry sign-in.")
  }
}

/** How long the page past a sign-in may take to come (ms). */
const LANDS = 10_000

/** Applies a code once; no result of filling it escapes the browser service. */
const apply = async (tab: Tab, held: Pending, code: string): Promise<Applied> => {
  await bound(tab, held)
  if (!/^[a-z0-9]{4,10}$/iu.test(code)) {
    throw new Error("Invalid verification code")
  }
  await signIn(tab, { otp: code })
  const until = Date.now() + LANDS
  for (;;) {
    if (await verified(tab, held.input.verified).catch(() => false)) {
      return "connected"
    }
    if (Date.now() > until) {
      break
    }
    await Bun.sleep(500)
  }
  const fields = await tab.page("signin()").catch(() => [])
  return Array.isArray(fields) && fields.some((f) => isJson(f) && f.kind === "code")
    ? "refused"
    : "gone"
}

/** Reads on for a card's code while it's up: one that comes late is put in and closes it. */
const keepLooking = (
  asks: AsksShape,
  item: string,
  held: Pending,
  sources: readonly CodeSource[],
  since: number,
): void => {
  const mine = Symbol(item)
  watches.set(item, mine)
  const card = cardKey(held.input.site, held.input.account)
  const open = () => watches.get(item) === mine
  const watching = async () => {
    await watchForCode({
      sources,
      since,
      wait: CARD_LIFE,
      open,
      caller: caller(card),
      keep: (code) => {
        kept.set(card, code)
      },
      apply: async (code) => {
        // Its tab let go: the page the card is for is gone, and no new one is opened for it.
        if (!session(held.input.session).opened) {
          return "gone"
        }
        return await withTab(held.input.session, null, async (tab) => {
          if (!open()) {
            kept.set(card, code)
            return "refused"
          }
          await reach()
          try {
            await bound(tab, held)
          } catch {
            return "gone"
          }
          return await apply(tab, held, code).catch(() => "refused" as const)
        })
      },
      close: async (status) => {
        await settle(asks, card, status)
      },
    })
  }
  void watching().catch((error: unknown) => {
    console.error(`${held.input.site} code card: ${String(error)}`)
  })
}

const challenge = tool(
  "challenge",
  {
    description:
      "Complete an authorized current sign-in code privately. Bind the exact HTTPS site/account and an authenticated-page URL+selector. It reads the code the site texted or emailed from every Mac's Messages and every connected Gmail account (by the site's domain, the domains it's known to mail codes from, or mail naming it; sources may add adapters with exact sender/service/account input), waiting up to 90 s for it, and opens a sealed input for the user only when none was found (looked says why, by source); while that card is up it goes on looking, and a code that comes then is put in and closes it. A repeat for the same site and account updates that card. Never read or paste an OTP in chat. No documents, orders or messages are sent.",
    input,
  },
  (given) =>
    Effect.gen(function* challenging() {
      const asks = yield* Asks
      return yield* Effect.tryPromise({
        catch: failureOf,
        try: async () => {
          const args: Input = { ...given, site: siteHost(given.site) }
          return await withTab(args.session, null, async (tab) => {
            await reach()
            await tab.ensure()
            const card = cardKey(args.site, args.account)
            if (await verified(tab, args.verified)) {
              await settle(asks, card, "done")
              return { connected: true }
            }
            const info = await tab.info()
            const page = new URL(info.url)
            if (page.protocol !== "https:" || page.hostname !== args.site || !args.account) {
              throw new CallerError(
                `The tab is on ${page.protocol}//${page.hostname}, not https://${args.site}: open its sign-in there, and give account`,
              )
            }
            if (
              (args.sources ?? []).some(
                (adapter) =>
                  adapter.input.account !== undefined && adapter.input.account !== args.account,
              )
            ) {
              throw new CallerError("A source's account is not the sign-in's account")
            }
            const fields = await tab.page("signin()")
            const field: unknown = Array.isArray(fields)
              ? fields.find((value) => isJson(value) && value.kind === "code")
              : undefined
            if (!isJson(field) || typeof field.n !== "number" || typeof field.fp !== "string") {
              throw new CallerError("The page shows no verification code field to answer")
            }
            // A repeat challenge answers through this sign-in's card, when this run still holds its key.
            const prior = readCards().find((c) => c.key === card)
            const before = prior === undefined ? undefined : pending.get(prior.item)
            if (prior !== undefined) {
              watches.delete(prior.item)
            }
            const pair = before ?? (await sealedKey())
            const held: Pending = {
              input: args,
              since: Date.now() - 30_000,
              field: field.n,
              fingerprint: field.fp,
              key: pair.key,
              secretKey: pair.secretKey,
              use: `${args.site} sign-in`,
            }
            // The given sources, and every Mac's Messages and Gmail account by the site's domain.
            const macs = await macApps().catch((): string[] => [])
            const sources = [
              { app: KEPT, tool: "authentication_code", input: {} },
              ...(args.sources ?? []),
              ...siteSources(args.site, macs),
            ]
            const since = held.since - 5 * 60_000
            const { code, looked } = await findCode({ sources, since, caller: caller(card) })
            if (code !== null) {
              const applied = await apply(tab, held, code).catch(async (error: unknown) => {
                await settle(asks, card, "dismissed")
                throw error
              })
              await settle(asks, card, applied === "connected" ? "done" : "dismissed")
              if (applied === "connected") {
                return { connected: true }
              }
              throw new Error(
                applied === "refused"
                  ? "The code it sent was put in and the page still asks for one: have the site send a new one, then challenge again."
                  : "Code was submitted but sign-in is not verified. Check the sign-in page.",
              )
            }
            // Counts only: whether mail came and couldn't be read, or nothing came at all.
            console.error(`${args.site}: no code found (${lookedSaid(looked)})`)
            const ask = {
              title: `${args.site} code`,
              body: `${args.site} code`,
              kind: "sealed" as const,
              completion: "owner" as const,
              answerTo: "challenge_answer",
              sealed: { key: pair.key, use: held.use },
              action: { label: "Retry", app: "browser", tool: "challenge", args },
            }
            // The card this sign-in opened before, revised in place; else a new one, its old ones closed.
            const revised =
              prior !== undefined && before !== undefined
                ? await Effect.runPromise(asks.open(ask, prior.item)).catch(() => null)
                : null
            if (revised === null) {
              await settle(asks, card, "dismissed")
            }
            const opened = revised ?? (await Effect.runPromise(asks.open(ask)))
            // Its time to be answered runs from when it's up, not from when the look began.
            const live = { ...held, since: Date.now() }
            pending.set(opened.id, live)
            rememberCard({ key: card, item: opened.id, at: Date.now() })
            expire(asks, opened.id)
            keepLooking(asks, opened.id, live, sources, since)
            return {
              connected: false,
              looked,
              item: opened.id,
              view: { app: "browser", name: "tab", input: { session: args.session } },
            }
          })
        },
      })
    }),
)

const answer = tool(
  "challenge_answer",
  {
    description: "Private sealed challenge input, verified before its owner closes it.",
    appOnly: true,
    input: Schema.Struct({
      item: Schema.String,
      status: Schema.optionalKey(Schema.String),
      enc: Schema.optionalKey(Schema.String),
      ct: Schema.optionalKey(Schema.String),
    }),
  },
  (args) =>
    Effect.gen(function* answering() {
      const asks = yield* Asks
      const held = pending.get(args.item)
      if (args.status !== undefined) {
        drop(args.item)
        return { connected: false }
      }
      if (held === undefined || args.enc === undefined || args.ct === undefined) {
        return yield* Effect.fail(new Error("Code expired. Retry sign-in."))
      }
      drop(args.item)
      const code = yield* Effect.tryPromise({
        catch: failureOf,
        try: async () =>
          await openSealed(held.secretKey, args.item, held.use, {
            enc: args.enc ?? "",
            ct: args.ct ?? "",
          }),
      })
      const applied = yield* Effect.tryPromise({
        catch: failureOf,
        try: async () =>
          await withTab(held.input.session, null, async (tab) => {
            await reach()
            await tab.ensure()
            return await apply(tab, held, code.trim())
          }),
      })
      if (applied !== "connected") {
        return yield* Effect.fail(new Error("Sign-in is not verified. Retry sign-in."))
      }
      yield* asks.close(args.item, "done")
      return { connected: true }
    }),
)

export const challengeTools = [challenge, answer]
