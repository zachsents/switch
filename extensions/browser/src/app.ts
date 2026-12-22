// The browser extension: this Mac's own browser (Chrome, or another Chromium browser), signed in as the
// user is there, driven through its Chrome extension and the browser's debugger in background tabs,
// grouped and collapsed out of the way. `run` hands a routine goal to the user's decision model;
// `act` is exact control; `secret` lists and keeps the vault's secrets fill_secret puts in fields; the tab widget shows the
// tab held for the user, which they drive from it; `browser.page` says what's in front. Ported from
// Switchboard's browser appendage.
import { hostname } from "node:os"

import { Effect, Queue, Schema } from "effect"
import {
  AppEvents,
  answer,
  BASIC_CATALOG,
  Caller,
  defineApp,
  defineEvent,
  Host,
  mcpApp,
  Models,
  Rejected,
  surface,
  Switch,
  tool,
} from "switch-ext-kit"
import type { WidgetDef, ModelsService, AsksService } from "switch-ext-kit"

import { challengeTools } from "./challenge.ts"
import { CallerError, failureOf } from "./caller-error.ts"

import * as chrome from "./chrome.ts"
import type { Json } from "./chrome.ts"
import { redact, redactUrl } from "./guard.ts"
import { maskReleased } from "./released.ts"
import { heldTabs } from "./held-tabs.ts"
import type { Lost } from "./held-tabs.ts"
import { concerns, DEFAULT_SESSION, ITEM_EVENTS, openCards } from "./open-cards.ts"
import * as secrets from "./secrets.ts"
import { newestHeld, onHeld } from "./session.ts"
import { parseKey, withTab } from "./tab.ts"
import { tabHtml } from "./view/build.ts"
import { NOTHING } from "./view/held.ts"
import { act, OPS } from "./ops.ts"
import { askedField, consented, guard, marked } from "./personal.ts"
import type { Decide, Done } from "./common.ts"
import * as portal from "./portal.ts"
import { run } from "./run.ts"
import * as previews from "./preview.ts"
import type { Tab } from "./tab.ts"

const APP = "browser"
/** This extension as cards name it: its name here, which its host gives it. */
const INSTANCE = process.env.SWITCH_EXTENSION ?? APP
const machine = process.env.SWITCH_MACHINE ?? hostname().split(".")[0] ?? "mac"

/** What's in front in this Mac's browser: the user looking at a page, or an agent's tab. */
export const PageEvent = defineEvent(
  "browser.page",
  1,
  Schema.Struct({
    machine: Schema.String,
    url: Schema.String,
    title: Schema.String,
    /** An agent is driving it. */
    agent: Schema.Boolean,
    /** None of the browser's windows is in front. */
    hidden: Schema.Boolean,
  }),
)

/** Whether this sense works: the bridge to the browser's extension, `chrome.bridge`. */
export const Heartbeat = defineEvent(
  "browser.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.String,
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      machine: Schema.String,
      browser: Schema.NullOr(Schema.String),
      connected: Schema.Boolean,
      open: Schema.Boolean,
      tabs: Schema.optionalKey(Schema.Finite),
    }),
  }),
)

/**
 * Something that went wrong in the Chrome extension (chrome.ts `ExtensionError`), on this Mac: its
 * errors row's surface is `chrome:<the Chrome extension's name>`.
 */
export const ExtensionErrorEvent = defineEvent(
  "browser.extension_error",
  1,
  Schema.Struct({
    machine: Schema.String,
    browser: Schema.NullOr(Schema.String),
    source: Schema.String,
    message: Schema.String,
    stack: Schema.String,
    host: Schema.String,
    version: Schema.String,
    build: Schema.NullOr(Schema.String),
    surface: Schema.optionalKey(Schema.String),
    /** A deliberate one (`test-error`), proving the path. */
    test: Schema.optionalKey(Schema.Boolean),
  }),
)

/** The surface a Chrome extension's errors are kept under: `chrome:<its name>`, `chrome:switch`. */
export const chromeSurface = (name: string) =>
  `chrome:${name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .replaceAll(/^-|-$/gu, "")}`

/** An error the Chrome extension reported, as its event. */
export const extensionErrorEvent = (error: chrome.ExtensionError) =>
  ExtensionErrorEvent.make({
    machine,
    browser: error.browser,
    source: error.source,
    message: error.message,
    stack: error.stack,
    host: error.host,
    version: error.version,
    build: error.build,
    surface: chromeSurface(error.extension),
    ...(error.test && { test: true }),
  })

/**
 * Whether the Chrome extension runs clean: failing while it has reported an error in the last
 * half hour, so the agent hears of it (a surprise) rather than only Chrome's Errors page showing it.
 */
export const ChromeHeartbeat = defineEvent(
  "browser.chrome.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.String,
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      machine: Schema.String,
      /** Its errors in the last half hour, and the release that reported the newest. */
      errors: Schema.Finite,
      version: Schema.NullOr(Schema.String),
    }),
  }),
)

/** A web page's new picture, for its preview widget. */
export const PreviewEvent = defineEvent(
  "browser.preview",
  1,
  Schema.Struct({
    url: Schema.String,
    title: Schema.String,
    image: Schema.String,
    takenAt: Schema.Finite,
  }),
)

/**
 * The tab held for the user changed: a hold, a release, a hold running out, or its tab closing. None
 * when nothing is. Held is what the browser has open, never one whose tab is gone.
 */
export const HeldEvent = defineEvent(
  "browser.held",
  1,
  Schema.Struct({ session: Schema.NullOr(Schema.String) }),
)

/**
 * A tab held for the user closed (by hand, or with the browser), so what was filled in it is gone:
 * its session, the open cards that need it, and the page it was on.
 */
export const LostEvent = defineEvent(
  "browser.lost",
  1,
  Schema.Struct({
    session: Schema.String,
    items: Schema.Array(Schema.String),
    url: Schema.String,
    title: Schema.String,
  }),
)

const LOOK_MS = 60_000
const BEAT_MS = 5 * 60_000
/** An error the Chrome extension reported keeps its heartbeat failing this long. */
const ERRORS_MS = 30 * 60_000

type Recent = readonly (chrome.ExtensionError & { readonly at: number })[]

/**
 * An error the Chrome extension reported: whether it's recorded (once while it keeps recurring, as
 * each new start of the worker says it again), and the recent ones its heartbeat counts. A test one
 * is recorded each time and never fails the heartbeat.
 */
export const takeError = (recent: Recent, error: chrome.ExtensionError, now: number) => {
  if (error.test) {
    return { recent, record: true }
  }
  const again = recent.some(
    (e) => e.source === error.source && e.message === error.message && e.version === error.version,
  )
  return { recent: [...recent, { ...error, at: now }], record: !again }
}

/** What the Chrome extension's heartbeat says of the errors it reported lately. */
export const chromeBeat = (recent: readonly chrome.ExtensionError[]) => {
  const newest = recent.at(-1) ?? null
  const failing =
    newest === null
      ? null
      : `The Chrome extension ${newest.version}${newest.build === null ? "" : ` (${newest.build})`} reported ${recent.length} error${recent.length === 1 ? "" : "s"} in the last 30m; newest: ${newest.message.slice(0, 200)}`
  return {
    entity: "sense:browser",
    summary: failing ?? "No errors",
    facts: { failing, machine, errors: recent.length, version: newest?.version ?? null },
  }
}

const summaryOf = (b: chrome.Bridge) => {
  if (b.failing !== null) {
    return b.failing
  }
  return b.connected && b.browser !== null ? `In ${b.browser}` : "No browser open"
}

/**
 * Emits each change of what's in front, as the extension says it, each error it reports (once while
 * it recurs), and the heartbeats: the bridge looked at each minute, and the Chrome extension's
 * errors, each beating every five minutes and at once when what's failing changes. All come from
 * this one loop, so the beats stop if it does.
 */
export const watch = Effect.gen(function* watching() {
  const events = yield* AppEvents
  const heard = yield* Queue.unbounded<
    { readonly page: chrome.Page } | { readonly error: chrome.ExtensionError }
  >()
  chrome.onPage((page) => {
    Queue.offerUnsafe(heard, { page })
  })
  chrome.onError((reported) => {
    Queue.offerUnsafe(heard, { error: reported })
  })
  let last = ""
  let lookedAt = 0
  let sent: string | null = null
  let sentAt = 0
  let recent: Recent = []
  let chromeSent: string | null = null
  let chromeSentAt = 0
  for (;;) {
    const next = yield* Effect.timeoutOption(Queue.take(heard), LOOK_MS)
    const page = next._tag === "Some" && "page" in next.value ? next.value.page : null
    if (next._tag === "Some" && "error" in next.value) {
      const { error } = next.value
      const { recent: kept, record } = takeError(recent, error, Date.now())
      recent = kept
      if (record) {
        yield* Effect.ignore(events.emit(extensionErrorEvent(error)))
      }
    }
    recent = recent.filter((e) => Date.now() - e.at < ERRORS_MS)
    const told = chromeBeat(recent)
    if (told.facts.failing !== chromeSent || Date.now() - chromeSentAt >= BEAT_MS) {
      chromeSent = told.facts.failing
      chromeSentAt = Date.now()
      yield* Effect.ignore(events.emit(ChromeHeartbeat.make(told)))
    }
    if (page !== null) {
      const payload = { machine, ...page, url: redactUrl(page.url) }
      const key = JSON.stringify(payload)
      if (key !== last) {
        last = key
        yield* Effect.ignore(events.emit({ type: PageEvent.type, payload }))
      }
    }
    if (Date.now() - lookedAt >= LOOK_MS) {
      lookedAt = Date.now()
      const b = yield* Effect.promise(chrome.bridge)
      if (sentAt === 0 || b.failing !== sent || Date.now() - sentAt >= BEAT_MS) {
        sent = b.failing
        sentAt = Date.now()
        const facts = { ...b, machine }
        const beat = { entity: "sense:browser", summary: summaryOf(b), facts }
        yield* Effect.ignore(events.emit(Heartbeat.make(beat)))
      }
    }
  }
})

/** Emits each web page's new picture as it's taken (preview.ts). */
export const pictures = Effect.gen(function* picturing() {
  const events = yield* AppEvents
  const shots = yield* Queue.unbounded<previews.Shot>()
  previews.onShot((shot) => {
    Queue.offerUnsafe(shots, shot)
  })
  for (;;) {
    const shot = yield* Queue.take(shots)
    yield* Effect.ignore(events.emit(PreviewEvent.make({ ...shot, url: redactUrl(shot.url) })))
  }
})

/** Emits each change of the tab held for the user (session.ts), which the tab widget updates on. */
export const holds = Effect.gen(function* holding() {
  const events = yield* AppEvents
  const changes = yield* Queue.unbounded<string | null>()
  onHeld((session) => {
    Queue.offerUnsafe(changes, session)
  })
  for (;;) {
    const session = yield* Queue.take(changes)
    yield* Effect.ignore(events.emit(HeldEvent.make({ session })))
  }
})

const why = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Keeps each tab an open card needs for as long as the card is open, and finds the ones that close
 * (held-tabs.ts): the cards read again as an item on this browser changes, the tabs as what's in
 * front does, and each minute.
 */
export const keeping = Effect.gen(function* keepingTabs() {
  const events = yield* AppEvents
  const host = yield* Host
  const brain = yield* Switch
  const heard = yield* Queue.unbounded<"cards" | "tabs">()
  const lost = yield* Queue.unbounded<Lost>()
  heldTabs.onLost((l) => {
    Queue.offerUnsafe(lost, l)
  })
  yield* Effect.forkScoped(
    Effect.forever(
      Effect.flatMap(Queue.take(lost), (l) =>
        Effect.ignore(
          events.emit(LostEvent.make({ ...l, items: [...l.items], url: redactUrl(l.url) })),
        ),
      ),
    ),
  )
  chrome.onPage(() => {
    Queue.offerUnsafe(heard, "tabs")
  })
  yield* Effect.forkScoped(
    Effect.ignore(
      host.follow(ITEM_EVENTS, (e) =>
        Effect.sync(() => {
          const id =
            typeof e.payload === "object" && e.payload !== null
              ? String(Reflect.get(e.payload, "id"))
              : ""
          if (concerns(INSTANCE, e.payload) || heldTabs.has(id)) {
            Queue.offerUnsafe(heard, "cards")
          }
        }),
      ),
    ),
  )
  const read = async (q: Readonly<Json>) => await Effect.runPromise(brain.read(q))
  /** The cards as last read aren't all taken in yet: at the start, and after a failure. */
  let isBehind = true
  let said = ""
  for (;;) {
    if (chrome.hasHands() && (isBehind || heldTabs.watching)) {
      const isReading: boolean = isBehind
      const failed = yield* Effect.tryPromise({
        try: async () => {
          await (isReading ? heldTabs.sync(await openCards(read, INSTANCE)) : heldTabs.look())
          return null
        },
        catch: why,
      }).pipe(Effect.catch((error) => Effect.succeed(error)))
      isBehind = failed !== null && isReading
      if (failed !== null && failed !== said) {
        yield* Effect.logWarning(`held tabs: ${failed}`)
      }
      said = failed ?? ""
    }
    // gap-filler: a tab closed behind the one in front is said by nothing the Chrome extension sends,
    // and a browser that wasn't there is found by looking; what's in front changing and an item's
    // event come at once.
    const first = yield* Effect.timeoutOption(Queue.take(heard), LOOK_MS)
    const rest = yield* Queue.clear(heard)
    isBehind ||= (first._tag === "Some" && first.value === "cards") || rest.includes("cards")
  }
})

const task = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: failureOf })

const output = (d: Done) => {
  const text = redact(maskReleased(d.text))
  return answer({ text }, [
    { type: "text", text },
    ...d.images.map((i) => ({ type: "image" as const, data: i.data, mimeType: "image/jpeg" })),
  ])
}

/**
 * Runs `work` on the named session's tab, once the extension is there. Every agent's call names its
 * work; one that names none is an approved card's `send`, which acts only on the page it was
 * prepared on.
 */
const onTab = Effect.fn(function* onTab(args: Json, work: (tab: Tab) => Promise<Done>) {
  const { thread } = yield* Caller
  return yield* task(async () => {
    guard(args)
    await chrome.reach()
    if (consented(args)) {
      // A Chrome Web Store copy older than these files has no consent yet: its hold runs out alone.
      await chrome.call("consent", {}, 10_000).catch((error: unknown) => {
        if (!(error instanceof Error && error.message === "the extension has no consent")) {
          throw error
        }
      })
    }
    const name =
      typeof args.session === "string" && args.session !== "" ? args.session : DEFAULT_SESSION
    const group = typeof args.group === "string" ? args.group : null
    return output(
      await withTab(name, group, async (tab) => {
        const first = await heldTabs.check(name, args, thread === null)
        const d = await work(tab)
        heldTabs.did(name, args)
        return first === null ? d : { ...d, text: `${first}\n${d.text}` }
      }),
    )
  })
})

/** The user's decision model, as the profile's browse role runs it. */
const decider = Effect.gen(function* deciding() {
  const models = yield* Models
  const decide: Decide = async (input, questions) =>
    await Effect.runPromise(models.decide(input, questions, "browse"))
  return decide
})

const optionalString = Schema.optionalKey(Schema.String)
const optionalNumber = Schema.optionalKey(Schema.Finite)
const optionalBoolean = Schema.optionalKey(Schema.Boolean)
const strings = Schema.optionalKey(Schema.Record(Schema.String, Schema.String))

const runTool = tool(
  "run",
  {
    description: marked(
      "Do a routine web task in the user's own browser on this Mac, signed in as they are there, with a fast decision model (about half a second a step): navigating, searching, following links, filling forms, multi-step clicking. Give one objective on one site with explicit steps (name exact link and button text when you know it), every string to type in facts, and files to upload in files. It works in a background tab (the session's, shared with act, so check and finish with act). It returns where the tab ended up and the steps it took, not an answer: status done (the model's belief, so check), blocked with why, max_steps, or needs_approval when the next step would commit something (send, submit, buy, post, delete): it stops there and gives the act call that does just that step, unless approved says the user asked for exactly this. Use act for fiddly widgets, judgment calls, reading, and anything visual. Never give it passwords, payment or identity numbers: it refuses them (act's sign_in signs in from the browser's saved passwords).",
    ),
    input: Schema.Struct({
      goal: Schema.String,
      url: optionalString,
      facts: strings,
      files: strings,
      max_steps: optionalNumber,
      approved: optionalBoolean,
      keystrokes: optionalBoolean,
      session: optionalString,
      group: optionalString,
      ...askedField,
    }),
  },
  (input) =>
    Effect.gen(function* running() {
      const decide = yield* decider
      return yield* onTab(input, async (tab) => await run(tab, input, decide))
    }),
)

const actTool = tool(
  "act",
  {
    description: marked(
      `Exact control of a tab in the user's own browser on this Mac, signed in as they are there, in the background (a collapsed tab group; their own tabs and focus are left alone). Each session is one tab that lasts between calls. Ops: look (the page as an outline with numbered elements; view: screenshot for an annotated screenshot), find {text} (elements by words, else by meaning), click {element | match | x, y; button, count, modifiers}, type {text, element?, submit?, append?} (replaces a field's text and checks it), set {element, value} (a dropdown option, a checkbox, a date), sign_in {account?, otp?, submit?} (fills a sign-in page after page, pressing Next or Enter after each, and nothing secret passes through you: account names a login in the user's vault (accounts lists them), whose username, password and authenticator code it fills, on its own sites only; without account, the vault's one login for the site if it has one; else the browser fills it from its saved passwords, account then being words from the saved sign-in, like its username; a page asking again is reported, never retried; a code the site texts or emails is read from the user's Messages (any Mac) and Gmail and filled by itself, waiting up to 90 s; otp puts in a code you were given), save_account {account, username?, sites?, password?: generate | page | a file's path, totp?: page | a file's path, element | match, length?} (keeps a login in the user's vault: generate has the vault make a strong password and fills the page's new-password fields, the old one staying in its history; page reads a password or two-factor key an element shows, never into your context), accounts {account?, forget?} (the vault's logins: usernames and sites, never secrets; forget moves one to its trash), fill_secret {secret; element | match | x, y; format?, slice?} (one of the vault's secrets by reference, like card/main.number, into the field straight from the vault, in the background, a text box inside another site's frame too (a card form's secure boxes: the frame's element, or a point in it): the secret tool lists them; format shapes it, each # its next letter or digit, like ##/##; slice [start, end] is the part one box of a split field takes), autofill {element | match | x, y; pick?} (the browser fills the field from what it has saved, a card's number, expiry and code at once: without pick it lists what it offers; pick is words from one, like a card's last four digits), key {keys: "Escape", "cmd+a", "Tab Tab Enter"}, hover, scroll {direction?, amount?, element | x, y}, drag {element | x, y, to}, screenshot {element? region? marks?}, text (the page's words), value {element, save_to?}, wait {text | gone | seconds}, navigate {url}, back, forward, reload, js {code} (JavaScript in the page; the last expression's value comes back), upload {element, paths}, dialog {accept, text?}, console, network {match? body?}, tabs, attach {tab: an id from tabs, or "front"}, show (brings the tab to the front of the screen), hold {hours?} (keeps it open for what no card waits on: a card whose live view shows the session, or whose Approve acts in it, keeps it open by itself until it's answered or closed), close_tab (when the page opened a new tab and the session moved to it: closes that tab and goes back to the one it came from, as it was), release {keep?} (ends the session, closing every tab it has, the one it came from too, and says which). steps (op steps, or steps alone): a list of ops run in order, stopping at the first that fails. Numbers stay with their element. match is text (or /regex/) in an element's line, like button "Send". Every op says where the tab is after it. sign_in and autofill bring the tab to the front for a few seconds. Never type passwords, payment or identity numbers (refused). A committal click (send, submit, buy, post, delete) is the user's unless they asked for exactly that: hold the tab and ask for approval first.`,
    ),
    input: Schema.Struct({
      op: Schema.optionalKey(Schema.Literals([...OPS, "steps"])),
      steps: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
      session: optionalString,
      group: optionalString,
      element: optionalNumber,
      match: optionalString,
      index: optionalNumber,
      x: optionalNumber,
      y: optionalNumber,
      to: Schema.optionalKey(Schema.Unknown),
      url: optionalString,
      text: optionalString,
      submit: optionalBoolean,
      append: optionalBoolean,
      keystrokes: optionalBoolean,
      value: Schema.optionalKey(Schema.Unknown),
      pick: optionalString,
      account: optionalString,
      otp: optionalString,
      backgroundOnly: optionalBoolean,
      keys: optionalString,
      repeat: optionalNumber,
      button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
      count: optionalNumber,
      modifiers: optionalString,
      direction: Schema.optionalKey(Schema.Literals(["down", "up", "left", "right"])),
      amount: optionalNumber,
      view: Schema.optionalKey(Schema.Literals(["text", "screenshot"])),
      region: Schema.optionalKey(Schema.Array(Schema.Finite)),
      marks: optionalBoolean,
      scale: optionalNumber,
      code: optionalString,
      seconds: optionalNumber,
      gone: optionalBoolean,
      timeout: optionalNumber,
      paths: Schema.optionalKey(Schema.Array(Schema.String)),
      accept: optionalBoolean,
      body: optionalString,
      errors: optionalBoolean,
      clear: optionalBoolean,
      tab: Schema.optionalKey(Schema.Union([Schema.Finite, Schema.String])),
      keep: optionalBoolean,
      hours: optionalNumber,
      save_to: optionalString,
      secret: optionalString,
      format: optionalString,
      slice: Schema.optionalKey(Schema.Array(Schema.Finite)),
      username: optionalString,
      sites: Schema.optionalKey(Schema.Array(Schema.String)),
      password: optionalString,
      totp: optionalString,
      length: optionalNumber,
      forget: optionalBoolean,
      ...askedField,
    }),
  },
  (input) =>
    Effect.gen(function* acting() {
      const decide = yield* decider
      return yield* onTab(input, async (tab) => await act(tab, input, decide))
    }),
)

const secretTool = tool(
  "secret",
  {
    description:
      "The user's secrets for forms in their vault (card numbers and codes, identity and bank numbers), which act's fill_secret puts straight into a field: list (names and what they hold, never a secret), import {card, name, label?} (keeps a card the browser has saved, its words like its last four digits, in the vault as name.number, .cvc, .month, .year, .expiry and .holder; it brings a tab to the front for a few seconds), forget {name} (moves it to the vault's trash).",
    input: Schema.Struct({
      op: Schema.Literals(["list", "import", "forget"]),
      card: optionalString,
      name: optionalString,
      label: optionalString,
      ...askedField,
    }),
  },
  (input) =>
    task(async () => {
      if (input.op === "import") {
        guard(input)
        if (input.card === undefined || input.name === undefined) {
          throw new CallerError(
            "import needs card (words from the card's line in the browser's suggestions) and name (like card/main)",
          )
        }
        return await secrets.importCard(input.card, input.name, input.label ?? null)
      }
      if (input.op === "forget") {
        const gone = await secrets.forget(input.name ?? "")
        return `Forgot ${gone.join(", ")}.`
      }
      const all = await secrets.list()
      return all.length === 0
        ? "The vault keeps no secrets for forms. import keeps a card the browser has saved."
        : all
            .map(
              (o) =>
                `- ${o.name}: ${o.title} (${o.kind}; ${o.fields
                  .filter((f) => f.set === true)
                  .map((f) => `${o.name}.${f.id}`)
                  .join(", ")})${o.urls.length > 0 ? `, only on ${o.urls.join(", ")}` : ""}`,
            )
            .join("\n")
    }),
)

/** The session a view shows: the one asked for, else the newest held for the user. */
export const shown = (session: string | undefined) => {
  const name = session ?? newestHeld()
  if (name === null || name === "") {
    // The tab widget asks every couple of seconds, held or not: nothing held is its answer, a refusal
    // the widget shows as words, never the extension failing.
    throw new Rejected({
      reason: "Nothing is held for you right now: a tab shows here when it waits on you",
      check: true,
    })
  }
  return name
}

const heldTool = tool(
  "held",
  {
    description:
      "The tab held for the user now, if any ({ session }, null when none): what the tab widget shows, refreshed when a tab is held or released.",
    readOnly: true,
    appOnly: true,
    input: Schema.Struct({ session: optionalString }),
  },
  (input) => {
    const session =
      input.session !== undefined && input.session !== "" ? input.session : newestHeld()
    return Effect.succeed(
      answer({ session }, [
        { type: "text", text: session === null ? "Nothing is held." : `Held: ${session}` },
      ]),
    )
  },
)

const viewTool = tool(
  "view",
  {
    description: "The tab held for the user, now: its picture, for the tab widget.",
    readOnly: true,
    appOnly: true,
    input: Schema.Struct({ session: optionalString }),
  },
  (input) =>
    task(async () => {
      const name = shown(input.session)
      await chrome.reach()
      return await withTab(name, null, async (tab) => {
        await heldTabs.check(name, { op: "look" }, false)
        await tab.ensure()
        const [{ url, title }, shot] = await Promise.all([tab.info(), tab.screenshot(null, 1)])
        return answer(
          {
            session: name,
            url: redactUrl(url),
            title,
            width: shot.width,
            height: shot.height,
            mimeType: "image/jpeg",
            data: shot.data,
          },
          [{ type: "image", data: shot.data, mimeType: "image/jpeg" }],
        )
      })
    }),
)

const inputTool = tool(
  "input",
  {
    description:
      "The user's own input to the tab the widget shows: a click, a scroll, typing or a key. What's typed is kept nowhere.",
    appOnly: true,
    input: Schema.Struct({
      session: Schema.String,
      kind: Schema.Literals(["click", "scroll", "type", "key"]),
      x: optionalNumber,
      y: optionalNumber,
      dy: optionalNumber,
      text: optionalString,
      keys: optionalString,
    }),
  },
  (input) =>
    task(async () => {
      await chrome.reach()
      await withTab(input.session, null, async (tab) => {
        await heldTabs.check(input.session, { op: input.kind }, false)
        const at = { x: input.x ?? 0, y: input.y ?? 0 }
        if (input.kind === "click") {
          await tab.clickAt(at)
        } else if (input.kind === "scroll") {
          const { width, height } = await tab.viewport()
          await tab.wheel(
            input.x === undefined ? { x: width / 2, y: height / 2 } : at,
            0,
            input.dy ?? 0,
          )
        } else if (input.kind === "type") {
          await tab.insert(input.text ?? "")
        } else {
          await tab.press(parseKey(input.keys ?? "Enter"))
        }
      })
      return { ok: true }
    }),
)

const portalTool = tool(
  "portal",
  {
    description:
      "An ask's live view of this Mac's screen, for the core to relay to the user's apps: open (watch to show it, control to drive it, with the session's tab brought to the front first, opened again if it closed, started over if it sat too long) or close a view.",
    appOnly: true,
    input: Schema.Struct({
      op: Schema.Literals(["open", "close"]),
      session: optionalString,
      scope: Schema.optionalKey(Schema.Literals(["watch", "control"])),
      grant: optionalString,
    }),
  },
  (input) =>
    task(async () => {
      if (input.op === "close") {
        await portal.close(input.grant ?? "")
        return { closed: true }
      }
      return { ...(await portal.open(input.session ?? DEFAULT_SESSION, input.scope ?? "watch")) }
    }),
)

const previewTool = tool(
  "preview",
  {
    description:
      "A web page's picture, taken in a headless browser apart from the user's windows and kept as a blob: { image, url, title, takenAt }. `url` the page; `every` how often it's taken again while asked for (5m, 30m, 60m; 30m by default); `width` the viewport's (320 to 1920, 1280 by default), 16:10; `signed_in` true to take it in the user's own browser on this Mac instead, signed in as they are there (a background tab of its own, closed once it's taken, never brought to the front), for a page behind a sign-in. One older than `every` comes back as it is while a new one is taken. The preview widget shows it, opening the page on a click: place it with this input.",
    readOnly: true,
    input: Schema.Struct({
      url: Schema.String,
      every: optionalString,
      width: optionalNumber,
      signed_in: optionalBoolean,
    }),
  },
  (input) =>
    task(async () => {
      const shot = await previews.preview(input)
      return answer({ ...shot }, [{ type: "text", text: JSON.stringify(shot) }])
    }),
)

// Built when the extension starts: Bun runs no macros from an installed package.
const html = tabHtml(APP)

const tabWidget: WidgetDef = {
  name: "tab",
  title: "Tab",
  surfaces: ["chat", "space"],
  resource: `ui://${APP}/tab`,
  // What's held, and when it changes: the widget calls and shows nothing until a tab is held.
  tool: "held",
  refresh: [HeldEvent.type],
  size: {
    aspect: "wide",
    ratio: 16 / 10,
    min: { cols: 2, rows: 2 },
    preferred: { cols: 6, rows: 4 },
    grows: true,
  },
  // As the page does (view/tab.ts): no picture is asked for until a tab is held, and they come
  // faster for 5 s after what the user does in it.
  jot: `
meta private
feed when:@session tool:view args:session every:#every ratio:1.6 interactive !input
text "${NOTHING}" unless:@session tone:muted center
\`\`\`js
let last = 0
set("every", 2000)
on("input", () => {
  const mine = (last += 1)
  set("every", 500)
  after(5000, () => mine === last && set("every", 2000))
})
\`\`\`
`,
  a2ui: () =>
    mcpApp("tab", {
      title: "Tab",
      html,
      toolResult: "/",
      allowedTools: [`${APP}_view`, `${APP}_input`],
    }),
}

// A web page's picture, edge to edge; a click opens the page.
const previewWidget: WidgetDef = {
  name: "preview",
  title: "Web page",
  surfaces: ["space", "chat"],
  resource: `ui://${APP}/preview`,
  tool: "preview",
  refresh: [PreviewEvent.type],
  size: {
    aspect: "wide",
    ratio: previews.RATIO,
    min: { cols: 2, rows: 2 },
    preferred: { cols: 4, rows: 3 },
    grows: true,
  },
  settings: [
    {
      key: "every",
      label: "Refresh",
      options: [
        { value: "5m", label: "5 min" },
        { value: "30m", label: "30 min" },
        { value: "60m", label: "Hourly" },
      ],
      initial: previews.DEFAULT_EVERY,
    },
  ],
  jot: `
link href:@url
  image src:@image alt:@title fit:cover aspect:[1.6]
`,
  a2ui: () =>
    surface("preview", BASIC_CATALOG, [
      {
        id: "root",
        component: "Button",
        variant: "borderless",
        child: "picture",
        action: { functionCall: { "@call": "openUrl", args: { url: { "@path": "/url" } } } },
      },
      {
        id: "picture",
        component: "Image",
        url: { "@path": "/image" },
        description: { "@path": "/title" },
        fit: "cover",
      },
    ]),
}

export const browserApp = defineApp<ModelsService | AsksService>({
  name: APP,
  version: "3",
  instructions:
    'The user\'s own browser on this Mac, signed in as they are there, in background tabs. run does routine web tasks with a decision model; act is exact control: its sign_in signs in from a login in the user\'s vault or the browser\'s saved passwords, and fill_secret puts a vault secret in a field. When the step left is the user\'s own in a tab (a CAPTCHA or other human check, which you never solve; a sign-in only they can finish; a passkey), fill everything else and put up an action item with a live view: portal {"app": "browser", "session": "<session>"}. Its card shows this Mac\'s screen live in both apps, their iPhone included, wherever they are; opening it brings that tab to the front, and they click, drag, scroll and type in it. A notification about it opens it. The tab stays open for as long as the item is, with no hold to set. Closed by hand all the same, it\'s a browser.lost event (its session, items and url), the view opens its page again, and an Approve that acts in it comes back to you: navigate there, redo the page, then revise the item. A page that times out while it waits (a sign-in, a passkey prompt) needs the address that starts it over, in the portal: "url": "<address>". The view goes there when nobody has used the tab for 5 minutes, or it closed. Give it only when nothing you filled in would be lost; a tab an open item\'s Approve acts in is never started over. Add a resolve_when that finds the page past the check when you can. Nothing in it is kept. Release sessions when done.',
  tools: [
    runTool,
    actTool,
    secretTool,
    heldTool,
    viewTool,
    inputTool,
    portalTool,
    previewTool,
    ...challengeTools,
  ],
  events: [
    PageEvent,
    Heartbeat,
    ChromeHeartbeat,
    ExtensionErrorEvent,
    PreviewEvent,
    HeldEvent,
    LostEvent,
  ],
  reaches: { follows: ["item.*"] },
  widgets: [tabWidget, previewWidget],
})
