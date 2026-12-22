// The tabs kept open for the user, known here from what the browser says is there, never assumed.
// A session is held for as long as a card open in his queue needs it (one whose live view shows it,
// or whose Approve acts in it), or until a time the agent gave (act's hold). Its tab may close all
// the same (by hand, the browser quitting): that's said once (`onLost`), and opening the card's view
// brings its last address back. Only the view does: a page opened again has lost what was filled in,
// so an Approve never acts on it, nor on any tab but the one its card was put up (or last revised)
// on, and comes back to the agent instead. Kept in the extension's folder, across restarts.
//
// All of it is this half's: a copy of the Chrome extension from the Web Store is updated on the
// store's own time, so nothing here asks more of the hands than it always had.
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"

import { Option, Schema } from "effect"
import { writeFileAtomic } from "switch-ext-kit"

import { CallerError } from "./caller-error.ts"
import * as chrome from "./chrome.ts"
import type { Json } from "./chrome.ts"
import { isJson } from "./chrome.ts"
import { redactUrl } from "./guard.ts"
import { noteHeld, session as sessionOf } from "./session.ts"

const FILE = "held.json"
const HANDS_MS = 10_000
/** A hold with no end: the last time a Date can be. */
const FOREVER = 8.64e15
/** A tab let go of stays this long for the work its card's answer wakes, unless that uses it. */
const GRACE_MS = 30 * 60_000
/** A page nobody has used for this long is started over as its view opens, when its card says where. */
const SAT_MS = 5 * 60_000
/** An answered card's Approve may still be on its way in this long after. */
const ANSWERED_MS = 10 * 60_000
/** A session's address is remembered this long past its hold, for a card the user opens again. */
const REMEMBER_MS = 7 * 24 * 3_600_000

/** A card open in the user's queue, on one of the sessions it needs. */
export interface OpenCard {
  readonly item: string
  readonly session: string
  /** The event that put it up as it is: a later one is the agent's word that it's ready again. */
  readonly seq: number
  /** Its Approve acts in the session. */
  readonly acts: boolean
  /** The address that starts its view's page over, with nothing the agent filled in to lose. */
  readonly start?: string
}

const KeptCard = Schema.Struct({
  item: Schema.String,
  session: Schema.String,
  seq: Schema.Finite,
  acts: Schema.Boolean,
  start: Schema.optionalKey(Schema.String),
  /** The tab it was put up on; null once that's gone. */
  tab: Schema.NullOr(Schema.Finite),
  /** When it was answered or closed; null while it's open. */
  ended: Schema.NullOr(Schema.Finite),
})
type Card = typeof KeptCard.Type

const KeptTab = Schema.Struct({
  session: Schema.String,
  /** The agent's own hold; a card's has no time. */
  until: Schema.Finite,
  /** When its last card was answered or closed; null while one is open, or none was. */
  over: Schema.NullOr(Schema.Finite),
  tab: Schema.NullOr(Schema.Finite),
  /** The last web page seen in it. */
  url: Schema.String,
  title: Schema.String,
  /** When its tab was found gone while held; null while it has one. */
  lost: Schema.NullOr(Schema.Finite),
  /** The tab a view opened again or started over, until the agent does. */
  reopened: Schema.NullOr(Schema.Finite),
  /** When its page was last used, by the agent or the user. */
  used: Schema.optionalKey(Schema.Finite),
})
type Held = typeof KeptTab.Type

const Kept = Schema.fromJsonString(
  Schema.Struct({ held: Schema.Array(KeptTab), cards: Schema.Array(KeptCard) }),
)

/** A held session whose tab closed, and the open cards that needed it. */
export interface Lost {
  readonly session: string
  readonly items: readonly string[]
  readonly url: string
  readonly title: string
}

interface Seen {
  readonly tab: number
  readonly url: string
  readonly title: string
}

const seenIn = (t: unknown): Seen | null =>
  isJson(t) && typeof t.tabId === "number"
    ? {
        tab: t.tabId,
        url: typeof t.url === "string" ? t.url : "",
        title: typeof t.title === "string" ? t.title : "",
      }
    : null

/** Ops that need no page of the session's. */
const ASIDE = new Set(["tabs", "accounts"])
/** Ops that give the session a page of their own, or end it. */
const AFRESH = new Set(["navigate", "attach", "release"])

/** Whether a call (act's, or run's with its `url`) starts its page over, uses the one there, or neither. */
export const startOf = (args: Json): "afresh" | "aside" | "page" => {
  if (typeof args.goal === "string") {
    return typeof args.url === "string" ? "afresh" : "page"
  }
  const steps = Array.isArray(args.steps) ? args.steps : [args]
  const first = steps
    .map((s: unknown) => (isJson(s) && typeof s.op === "string" ? s.op : String(args.op)))
    .find((op) => !ASIDE.has(op))
  if (first === undefined) {
    return "aside"
  }
  return AFRESH.has(first) ? "afresh" : "page"
}

/** Ops that leave a page as it is, so it times out all the same. */
const READS = new Set([
  ...ASIDE,
  "look",
  "find",
  "screenshot",
  "text",
  "value",
  "wait",
  "js",
  "console",
  "network",
  "hover",
  "scroll",
  "show",
  "hold",
  "release",
])

/** Whether a call uses its page, as a person would: not one that only reads it. */
const uses = (args: Json) => {
  const steps = Array.isArray(args.steps) ? args.steps : [args]
  return (
    typeof args.goal === "string" ||
    steps.some(
      (s: unknown) => !READS.has(isJson(s) && typeof s.op === "string" ? s.op : String(args.op)),
    )
  )
}

export class HeldTabs {
  private readonly held = new Map<string, Held>()
  private readonly cards = new Map<string, Card>()
  /** What `noteHeld` last heard of each session. */
  private readonly noted = new Map<string, number>()
  /** The hold the hands last took for each session: its tab, and until when. */
  private readonly asked = new Map<string, string>()
  /** When each session's page was last used, held yet or not. */
  private readonly usedAt = new Map<string, number>()
  private saved = ""
  private readonly lostListeners: ((lost: Lost) => void)[] = []
  private gate: Promise<unknown> = Promise.resolve()
  private readonly call: typeof chrome.call
  private readonly file: string

  constructor(call: typeof chrome.call = chrome.call, file = path.resolve(FILE)) {
    this.call = call
    this.file = file
    const kept = existsSync(file)
      ? Schema.decodeUnknownOption(Kept)(readFileSync(file, "utf-8"))
      : Option.none()
    if (Option.isSome(kept)) {
      for (const h of kept.value.held) {
        this.held.set(h.session, h)
        this.usedAt.set(h.session, h.used ?? 0)
      }
      for (const c of kept.value.cards) {
        this.cards.set(`${c.item} ${c.session}`, c)
      }
    }
  }

  /** Hears of each held session whose tab closed, once. */
  onLost(listener: (lost: Lost) => void) {
    this.lostListeners.push(listener)
  }

  /** A session's page was used just now. */
  use(session: string) {
    this.usedAt.set(session, Date.now())
  }

  /** A call went through in a session. */
  did(session: string, args: Json) {
    if (uses(args)) {
      this.use(session)
    }
  }

  /** Whether any tab is kept open here, so there's something to look at. */
  get watching() {
    return [...this.held.keys()].some((s) => this.wanted(s) > Date.now())
  }

  /** Whether an open card known here is this item. */
  has(item: string) {
    return [...this.cards.values()].some((c) => c.item === item && c.ended === null)
  }

  /** The open cards that need a session. */
  private openOn(session: string) {
    return [...this.cards.values()].filter((c) => c.session === session && c.ended === null)
  }

  private isHeld(session: string) {
    return (this.held.get(session)?.until ?? 0) > Date.now() || this.openOn(session).length > 0
  }

  /** Until when a session's tab is to stay open. */
  private wanted(session: string) {
    if (this.openOn(session).length > 0) {
      return FOREVER
    }
    const h = this.held.get(session)
    return h === undefined ? 0 : Math.max(h.until, h.over === null ? 0 : h.over + GRACE_MS)
  }

  /** One look or change at a time, saved and said once it's made. */
  private async turn<A>(work: () => Promise<A>): Promise<A> {
    const before = this.gate
    const mine = Promise.withResolvers<null>()
    this.gate = mine.promise
    await before
    try {
      return await work()
    } finally {
      this.settle()
      mine.resolve(null)
    }
  }

  /** Forgets what's long over, keeps the rest on disk, and says what's held now. */
  private settle() {
    const now = Date.now()
    for (const [key, c] of this.cards) {
      if (c.ended !== null && c.ended < now - ANSWERED_MS) {
        this.cards.delete(key)
      }
    }
    for (const [name, h] of this.held) {
      if (!this.isHeld(name) && Math.max(h.until, h.over ?? 0) < now - REMEMBER_MS) {
        this.held.delete(name)
      }
      const used = this.usedAt.get(name)
      if (used !== undefined && used !== h.used && this.held.has(name)) {
        this.held.set(name, { ...h, used })
      }
      const until = this.openOn(name).length > 0 ? Infinity : h.until
      const said = h.tab !== null && until > now ? until : 0
      if ((this.noted.get(name) ?? 0) !== said) {
        this.noted.set(name, said)
        noteHeld(name, said)
      }
    }
    const kept = JSON.stringify({ held: [...this.held.values()], cards: [...this.cards.values()] })
    if (kept !== this.saved) {
      writeFileAtomic(this.file, kept, 0o600)
      this.saved = kept
    }
  }

  /** Every session's tab, as the browser has them. */
  private async tabs() {
    const all = await this.call("tabs", {}, HANDS_MS)
    const found = new Map<string, Seen>()
    for (const t of Array.isArray(all) ? all : []) {
      const seen = seenIn(t)
      if (seen !== null && isJson(t) && typeof t.session === "string") {
        found.set(t.session, seen)
      }
    }
    return found
  }

  private async tabOf(session: string) {
    try {
      return seenIn(await this.call("tab", { session }, HANDS_MS))
    } catch (error) {
      // Closing as it was asked for: gone all the same.
      if (error instanceof Error && error.message.includes("No tab with id")) {
        return null
      }
      throw error
    }
  }

  /** Has the hands keep a session's tab open as long as it's wanted, said once for each tab and time. */
  private async keep(session: string) {
    const tab = this.held.get(session)?.tab ?? null
    const until = this.wanted(session)
    const asking = `${tab} ${until}`
    if (tab === null || until <= Date.now() || this.asked.get(session) === asking) {
      return
    }
    await this.call("hold", { session, until }, HANDS_MS)
    this.asked.set(session, asking)
  }

  /** Takes in every session's tab, and has the hands keep each as it's wanted. */
  private takeAll(tabs: ReadonlyMap<string, Seen>) {
    for (const name of this.held.keys()) {
      this.take(name, tabs.get(name) ?? null)
    }
  }

  private async keepAll() {
    for (const name of this.held.keys()) {
      // One whose tab closed since is found gone at the next look.
      await this.keep(name).catch(() => null)
    }
  }

  /** Takes in what the browser says of a session's tab: where it is, another in its place, or gone. */
  private take(session: string, seen: Seen | null) {
    const was = this.held.get(session)
    if (was === undefined) {
      return
    }
    if (seen === null) {
      if (was.tab === null) {
        return
      }
      const isHeld = this.isHeld(session)
      this.offTab(session)
      this.held.set(session, {
        ...was,
        tab: null,
        reopened: null,
        lost: isHeld ? Date.now() : null,
      })
      // The next tab of the session starts with nothing known of this one.
      const s = sessionOf(session)
      s.opened = false
      s.world = null
      if (isHeld) {
        const { url, title } = was
        const items = [...new Set(this.openOn(session).map((c) => c.item))]
        for (const listener of this.lostListeners) {
          listener({ session, items, url, title })
        }
      }
      return
    }
    const isWeb = /^https?:/u.test(seen.url)
    this.held.set(session, {
      ...was,
      tab: seen.tab,
      ...(isWeb && { url: seen.url, title: seen.title }),
      lost: null,
      reopened: was.reopened === seen.tab ? was.reopened : null,
    })
  }

  /** A session's tab is gone: no card of its is on one any more. */
  private offTab(session: string) {
    this.asked.delete(session)
    for (const [key, c] of this.cards) {
      if (c.session === session) {
        this.cards.set(key, { ...c, tab: null })
      }
    }
  }

  /** Looks at every session held, as the browser has it now. */
  async look() {
    await this.turn(async () => {
      this.takeAll(await this.tabs())
      await this.keepAll()
    })
  }

  /**
   * The cards open now, all of them: each one's sessions are held, and one that's no longer among
   * them lets go of its own. A card is on the tab its session had when it was put up or last
   * revised; one a view opened again or started over is no card's until the agent starts it over.
   */
  async sync(open: readonly OpenCard[]) {
    await this.turn(async () => {
      const tabs = await this.tabs()
      this.takeAll(tabs)
      const now = Date.now()
      const keys = new Set(open.map((c) => `${c.item} ${c.session}`))
      const over = new Set<string>()
      for (const [key, c] of this.cards) {
        if (!keys.has(key) && c.ended === null) {
          this.cards.set(key, { ...c, ended: now })
          over.add(c.session)
        }
      }
      for (const c of open) {
        const key = `${c.item} ${c.session}`
        const was = this.cards.get(key)
        const seen = tabs.get(c.session) ?? null
        const isAgain = seen !== null && this.held.get(c.session)?.reopened === seen.tab
        const isReady = was === undefined || was.seq < c.seq
        const current = isAgain ? null : (seen?.tab ?? null)
        this.cards.set(key, { ...c, tab: isReady ? current : was.tab, ended: null })
        const h = this.held.get(c.session)
        if (h === undefined) {
          const { url = "", title = "" } = seen ?? {}
          const isWeb = /^https?:/u.test(url)
          this.held.set(c.session, {
            session: c.session,
            until: 0,
            over: null,
            tab: seen?.tab ?? null,
            url: isWeb ? url : "",
            title: isWeb ? title : "",
            lost: null,
            reopened: null,
          })
        } else {
          this.held.set(c.session, { ...h, over: null })
        }
      }
      for (const name of over) {
        const h = this.held.get(name)
        if (h !== undefined && this.openOn(name).length === 0) {
          this.held.set(name, { ...h, until: Math.min(h.until, now), over: now, lost: null })
        }
      }
      await this.keepAll()
    })
  }

  /** The agent's own hold on a session's tab, for what waits on it without a card. */
  async hold(session: string, until: number) {
    await this.turn(async () => {
      const seen = await this.tabOf(session)
      if (seen === null) {
        throw new CallerError("This session has no tab open to hold: navigate opens one")
      }
      const was = this.held.get(session)
      // Said again, it's the newest held.
      this.held.delete(session)
      this.noted.delete(session)
      this.held.set(session, {
        session,
        until,
        over: null,
        tab: was?.tab ?? null,
        url: was?.url ?? "",
        title: was?.title ?? "",
        lost: null,
        reopened: was?.reopened ?? null,
      })
      this.take(session, seen)
      await this.keep(session)
    })
  }

  /**
   * Ends a session, as `work` does it in the browser: its hold too. Open cards that need it keep its
   * address, for their view, and are answered.
   */
  async release(session: string, work: () => Promise<unknown>) {
    return await this.turn(async () => {
      if (this.held.has(session)) {
        this.take(session, await this.tabOf(session))
      }
      const ended = await work()
      const h = this.held.get(session)
      const items = [...new Set(this.openOn(session).map((c) => c.item))]
      this.offTab(session)
      if (h !== undefined) {
        this.held.set(session, {
          ...h,
          until: Math.min(h.until, Date.now()),
          over: null,
          tab: null,
          lost: items.length > 0 ? Date.now() : null,
          reopened: null,
        })
      }
      return { ended, items }
    })
  }

  /**
   * Before a call acts in a session: refused when the tab held there closed, unless it starts the
   * page over, so it never acts on an empty page in its place. A card's Approve (`isApproval`) is
   * refused too on any tab but the one its card was put up on. Else what the agent should know
   * first, if anything.
   */
  async check(session: string, args: Json, isApproval: boolean): Promise<string | null> {
    const start = startOf(args)
    const acting = () => [...this.cards.values()].filter((c) => c.session === session && c.acts)
    if (start === "aside" || (!this.held.has(session) && acting().length === 0)) {
      return null
    }
    return await this.turn(async () => {
      const seen = await this.tabOf(session)
      this.take(session, seen)
      const h = this.held.get(session)
      if (start === "afresh") {
        if (h !== undefined) {
          this.held.set(session, { ...h, reopened: null })
        }
        return null
      }
      const was = h !== undefined && h.url !== "" ? ` It was on ${redactUrl(h.url)}.` : ""
      const isAgain = seen !== null && h?.reopened === seen.tab
      if (isApproval && (isAgain || acting().some((c) => c.tab !== (seen?.tab ?? -1)))) {
        throw new CallerError(
          `The tab this was prepared in is gone, and what was filled in it with it; nothing was done.${was} Navigate there and redo the page.`,
        )
      }
      if (h !== undefined && h.lost !== null && this.isHeld(session)) {
        throw new CallerError(
          `The tab held in this session was closed, and what was filled in it is gone; nothing was done.${was} Navigate there and redo the page${this.openOn(session).length > 0 ? ", then revise its card" : ""}.`,
        )
      }
      return isAgain
        ? "This page was started over for its card's live view, as its tab had closed or it had sat too long: what the agent had filled in is gone. To redo it, navigate first, then revise the card."
        : null
    })
  }

  /**
   * The address that starts a session's page over: its newest card's. While its tab is there, only
   * when every card open on it gives one and none's Approve acts in it, so nothing filled in for a
   * card is ever lost to a view.
   */
  private startAt(session: string, isThere: boolean) {
    const open = this.openOn(session).toSorted((a, b) => b.seq - a.seq)
    const isFree = open.every((c) => !c.acts && c.start !== undefined)
    return isThere && !isFree ? null : (open.find((c) => c.start !== undefined)?.start ?? null)
  }

  /** Where a view has to take a session's page first: null when the one there will do. */
  private async due(session: string, isDriven: boolean) {
    const seen = await this.tabOf(session)
    this.take(session, seen)
    const start = this.startAt(session, seen !== null)
    if (seen === null) {
      const url = start ?? this.held.get(session)?.url ?? ""
      if (url === "") {
        throw new CallerError("The page this shows was closed, and where it was isn't known")
      }
      return { url, isThere: false }
    }
    const hasSat = Date.now() - (this.usedAt.get(session) ?? 0) > SAT_MS
    return start !== null && hasSat && !isDriven ? { url: start, isThere: true } : null
  }

  /**
   * Brings a session's tab to the front for its card's view, on a page the user can use: opened again
   * if it closed, and started over where its card says if nobody has used it for a while, since a
   * page left alone times out (a sign-in's). `isDriven`: another view of it is open, so he's on it.
   */
  async view(session: string, isDriven = false) {
    if ((await this.turn(async () => await this.due(session, isDriven))) !== null) {
      // One that won't start over (it asks "Leave site?") is shown as it is, for him to answer.
      await sessionOf(session).locked(async () => {
        await this.turn(async () => {
          // Another view of it, or the agent, may have been first.
          const due = await this.due(session, isDriven)
          if (due === null) {
            return
          }
          try {
            await this.startOver(session, due.url, due.isThere)
          } catch (error) {
            if (!due.isThere) {
              throw error
            }
          }
        })
      })
    }
    this.use(session)
    await this.call("show", { session }, HANDS_MS)
  }

  private async startOver(session: string, url: string, isThere: boolean) {
    const opened = seenIn(await this.call("open", { session, group: null }, 30_000))
    if (opened === null) {
      throw new Error("The browser opened no tab")
    }
    // Known for what it is before anything else can go wrong: never a card's to act on.
    const h = this.held.get(session)
    if (h !== undefined) {
      this.offTab(session)
      this.held.set(session, { ...h, tab: opened.tab, url, lost: null, reopened: opened.tab })
      await this.keep(session)
    }
    if (isThere) {
      sessionOf(session).world = null
    }
    await this.call(
      "cdp",
      { session, group: null, method: "Page.navigate", params: { url } },
      30_000,
    )
    this.use(session)
  }
}

/** This Mac's. */
export const heldTabs = new HeldTabs()
