// Secret requests: a link someone outside Switch opens in any browser, with no sign-in, to send the
// user secrets (an API key, a token, a password, a note) straight into the vault. One request asks
// for one field or several; each names the vault item it fills. The page seals each value in the
// browser (switch-ext-kit's HPKE, the same as a sealed ask) to a one-time key only this extension
// holds, so what crosses the public proxy, the core and its webhook relay is ciphertext; it's opened
// here and written into the items the request names. Nothing it opens is logged, recorded or said:
// the event and the audit name only which fields came.
//
// The link is the extension's webhook address (`SWITCH_HOOK_URL`, the core's `/in/secrets/<token>`)
// on the standard https port (or `SECRETS_LINK_ORIGIN`'s, when set), with `?r=<request token>`. A request is kept sealed under the vault
// key in the asks table as `request:<hash of its token>`, so the token isn't in the file in the
// clear. A link lasts until it expires (14 days unless asked otherwise) or it's closed, whatever has
// come: each field can be sent again, which replaces what its item holds (audited, and the user is
// told which fields, never what). The page shows each field as saved (and when) or not yet, never a
// value. Its key is forgotten once it closes. Posts to one are limited, and so are wrong links. Its page is drawn in the brand it picks (brands.ts), neutral
// when none.
import { createHash, randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"

import { Schema } from "effect"

import { brandNamed, brandOf, NEUTRAL } from "./brands.ts"
import type { Brand } from "./brands.ts"
import { newKeyPair, openFrom } from "./crypto.ts"
import type { Item, Kind } from "./model.ts"
import { isName, ItemId, KINDS, TEMPLATES } from "./model.ts"
import * as ops from "./ops.ts"
import type { PageConfig, PageField } from "./request-config.ts"
import * as store from "./store.ts"
import type { Vault } from "./store.ts"

const DAY = 86_400_000
/** How long a request lasts unless asked otherwise, and the most it may. */
export const DEFAULT_DAYS = 14
const MOST_DAYS = 120
/** Posts one request takes: in an hour, and ever. */
const POSTS_PER_HOUR = 30
const POSTS_EVER = 300
/** Wrong links any one minute, past which every unknown one is turned away for a while. */
const MISSES_PER_MINUTE = 30
/** The longest value a field takes, in characters. */
const MOST_CHARS = 8000
export const MOST_FIELDS = 12
const NOTES = "notes"

const Field = Schema.Struct({
  /** What the page calls it ("Production API key"). */
  label: Schema.String,
  /** The vault item it goes into, by name: made when there's none. */
  item: Schema.String,
  /** A line under it on the page ("Header X-Api-Key"). */
  help: Schema.optionalKey(Schema.String),
  /** That item's title when it's made. */
  title: Schema.optionalKey(Schema.String),
  /** The item's kind when it's made: api-key when left out; a note takes several lines. */
  kind: Schema.optionalKey(Schema.Literals(KINDS)),
  /** The item's field it fills; the kind's main secret when left out (a note's text). */
  field: Schema.optionalKey(Schema.String),
  /** The page marks it optional. */
  optional: Schema.optionalKey(Schema.Boolean),
})

export const RequestInput = Schema.Struct({
  /** The page's heading. */
  title: Schema.String,
  /** A short paragraph under the heading. */
  message: Schema.optionalKey(Schema.String),
  /** The brand the page is drawn in, by id; neutral when left out. */
  brand: Schema.optionalKey(Schema.String),
  fields: Schema.Array(Field),
  /** Days it stays open; an ISO date for an end of its own. */
  days: Schema.optionalKey(Schema.Finite),
  until: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  folder: Schema.optionalKey(Schema.String),
  /** The spaces the items it makes are used from. */
  spaces: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type RequestInput = typeof RequestInput.Type

const KeptField = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  hint: Schema.String,
  item: Schema.String,
  title: Schema.String,
  kind: Schema.Literals(KINDS),
  field: Schema.String,
  /** Absent on requests made before fields could be required: each was optional then. */
  optional: Schema.optionalKey(Schema.Boolean),
  /** When it last came; 0 while it hasn't. */
  got: Schema.Finite,
})
type KeptField = typeof KeptField.Type

const Kept = Schema.Struct({
  kind: Schema.Literal("request"),
  token: Schema.String,
  key: Schema.String,
  /** Forgotten ("") once it closes. */
  secretKey: Schema.String,
  title: Schema.String,
  message: Schema.String,
  /** The brand's id; absent on a request made before brands, drawn from `from` and `site`. */
  brand: Schema.optionalKey(Schema.String),
  from: Schema.optionalKey(Schema.String),
  site: Schema.optionalKey(Schema.String),
  fields: Schema.Array(KeptField),
  /** A notes box (requests made before note fields), kept in a note item of this name. */
  notesItem: Schema.optionalKey(Schema.String),
  /** When its notes last came. */
  notesGot: Schema.optionalKey(Schema.Finite),
  tags: Schema.Array(Schema.String),
  folder: Schema.String,
  spaces: Schema.Array(Schema.String),
  created: Schema.Finite,
  expires: Schema.Finite,
  /** When it closed, and why; 0 and "" while open. */
  closed: Schema.Finite,
  why: Schema.String,
  posts: Schema.Array(Schema.Finite),
})
type Kept = typeof Kept.Type
const decodeKept = Schema.decodeUnknownOption(Kept)

const PREFIX = "request:"
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 32)
const idOf = (token: string) => `${PREFIX}${hashOf(token)}`
/** How tools name a request: the start of its hash, never its token. */
const shortOf = (r: Kept) => hashOf(r.token).slice(0, 10)

const keep = async (v: Vault, r: Kept) => {
  await store.keepAsk(v, idOf(r.token), r)
}

const read = async (v: Vault, id: string): Promise<Kept | null> => {
  const raw = await store.askOf(v, id)
  const kept = decodeKept(raw)
  return kept._tag === "Some" ? kept.value : null
}

const all = async (v: Vault) => {
  const out: Kept[] = []
  for (const id of store.askIds(v).filter((i) => i.startsWith(PREFIX))) {
    const r = await read(v, id)
    if (r) {
      out.push(r)
    }
  }
  return out
}

/**
 * Where links point: the webhook address on the standard https port, the one a link in an email
 * should be (the public proxy serves `/in/<extension>` there too). An http address stays as it is.
 */
export const publicBase = (hook: string | null): string | null => {
  if (hook === null) {
    return null
  }
  const url = URL.parse(hook)
  if (url === null || url.protocol !== "https:") {
    return hook
  }
  url.port = ""
  return url.href
}

/** A request's link, from its public base. */
export const linkOf = (base: string, token: string) => `${base}?r=${token}`

/**
 * Where links point: the webhook address, its scheme, host and port swapped for `origin` when one is
 * given (`SECRETS_LINK_ORIGIN`); null when there's no webhook address.
 */
export const baseOf = (hook: string | null, origin = process.env.SECRETS_LINK_ORIGIN ?? "") => {
  if (hook === null || origin.trim() === "") {
    return hook
  }
  const at = new URL(hook)
  return `${new URL(origin.trim()).origin}${at.pathname}`
}

const fieldOf = (kind: Kind, given: string | undefined) =>
  given ?? (kind === "note" ? NOTES : (TEMPLATES[kind][0]?.[0] ?? "credential"))

/** Opens a request: its link, when it ends, and what it asks for. */
export const open = async (
  v: Vault,
  input: RequestInput,
  base: string | null,
  now = Date.now(),
) => {
  if (base === null) {
    throw new Error("The core gives this extension no public address (its config has no hooks.url)")
  }
  if (input.fields.length === 0 || input.fields.length > MOST_FIELDS) {
    throw new Error(`A request asks for 1 to ${MOST_FIELDS} fields`)
  }
  if (input.title.trim() === "") {
    throw new Error("A request has a title")
  }
  const brand = input.brand?.trim().toLowerCase() ?? ""
  if (brand !== "" && brandOf(v.at, brand) === NEUTRAL) {
    throw new Error(`No brand is ${brand}: brands lists them, brand_save makes one`)
  }
  const fields = input.fields.map((f, i): KeptField => {
    const name = f.item.trim().toLowerCase()
    if (!isName(name)) {
      throw new Error(`${f.item} isn't an item name: lowercase letters, digits and . _ / @ -`)
    }
    if (f.label.trim() === "") {
      throw new Error("Each field has a label")
    }
    const kind = f.kind ?? "api-key"
    return {
      id: `f${i + 1}`,
      label: f.label.trim(),
      hint: f.help?.trim() ?? "",
      item: name,
      title: f.title ?? f.label.trim(),
      kind,
      field: fieldOf(kind, f.field),
      optional: f.optional ?? false,
      got: 0,
    }
  })
  const until = input.until === undefined ? Number.NaN : Date.parse(input.until)
  const expires = Number.isFinite(until)
    ? until
    : now + Math.max(1, Math.min(input.days ?? DEFAULT_DAYS, MOST_DAYS)) * DAY
  if (expires <= now || expires > now + MOST_DAYS * DAY) {
    throw new Error(`A request ends after now and within ${MOST_DAYS} days`)
  }
  const pair = await newKeyPair()
  const token = randomBytes(24).toString("base64url")
  const r: Kept = {
    kind: "request",
    token,
    key: pair.key,
    secretKey: pair.secretKey,
    title: input.title.trim(),
    message: input.message?.trim() ?? "",
    brand,
    fields,
    tags: [...(input.tags ?? [])],
    folder: input.folder ?? "",
    spaces: [...(input.spaces ?? [])],
    created: now,
    expires,
    closed: 0,
    why: "",
    posts: [],
  }
  await keep(v, r)
  return { link: linkOf(base, token), ...summary(r, base) }
}

const summary = (r: Kept, base: string | null) => ({
  id: shortOf(r),
  title: r.title,
  brand: r.brand ?? r.from ?? "",
  ...(base !== null && r.closed === 0 && { link: linkOf(base, r.token) }),
  state: r.closed === 0 ? "open" : r.why,
  created: new Date(r.created).toISOString(),
  expires: new Date(r.expires).toISOString(),
  ...(r.closed > 0 && { closed: new Date(r.closed).toISOString() }),
  fields: [
    ...r.fields.map((f) => ({
      label: f.label,
      item: `${f.item}${f.field === fieldOf(f.kind, undefined) ? "" : `.${f.field}`}`,
      optional: f.optional !== false,
      received: f.got > 0 ? new Date(f.got).toISOString() : false,
    })),
    ...((r.notesItem ?? "") === ""
      ? []
      : [
          {
            label: "Notes",
            item: r.notesItem ?? "",
            optional: true,
            received: (r.notesGot ?? 0) > 0 ? new Date(r.notesGot ?? 0).toISOString() : false,
          },
        ]),
  ],
})
export type Summary = ReturnType<typeof summary>

/** Which request `which` names: its id, its link, or its title. */
const matches = (r: Kept, which: string) => {
  const want = which.trim()
  return (
    want === shortOf(r) || want.endsWith(`r=${r.token}`) || r.title === want || want === r.token
  )
}

/** Every request, newest first, with which fields have come (never a value); `which` picks one. */
export const list = async (
  v: Vault,
  base: string | null,
  options: { readonly which?: string; readonly open?: boolean } = {},
  now = Date.now(),
) => {
  const out = []
  for (const kept of await all(v)) {
    const r = await lapse(v, kept, now)
    if (options.which !== undefined && !matches(r, options.which)) {
      continue
    }
    if (options.open === true && r.closed > 0) {
      continue
    }
    out.push(summary(r, base))
  }
  if (options.which !== undefined && out.length === 0) {
    throw new Error(`No request is ${options.which}`)
  }
  return { requests: out.toSorted((a, b) => b.created.localeCompare(a.created)) }
}

const close = async (v: Vault, r: Kept, why: string, now: number): Promise<Kept> => {
  const next = { ...r, secretKey: "", closed: now, why }
  await keep(v, next)
  return next
}

/** One past its end, closed. */
const lapse = async (v: Vault, r: Kept, now: number) =>
  r.closed === 0 && now >= r.expires ? await close(v, r, "expired", now) : r

/** Closes a request by its id, link or title. */
export const shut = async (v: Vault, which: string, base: string | null, now = Date.now()) => {
  const every = await all(v)
  const named = every.filter((r) => r.closed === 0 && matches(r, which))
  const [found] = named
  if (found === undefined) {
    throw new Error(`No open request is ${which.trim()}`)
  }
  if (named.length > 1) {
    throw new Error(`${named.length} open requests are ${which.trim()}: name one by its id`)
  }
  return summary(await close(v, found, "closed", now), base)
}

// ——— The page and its posts ———

/** One post to the webhook address, as the core hands it over. */
export interface Post {
  readonly method: string
  readonly query: Readonly<Record<string, string>>
  readonly body: string
}

export interface Reply {
  readonly status: number
  readonly body: string
  readonly headers: Readonly<Record<string, string>>
}

/** What came, for the `secrets.received` event: labels and item names, never a value. */
export interface Received {
  readonly title: string
  readonly received: readonly string[]
  /** Those of them that replaced what an earlier send had put there. */
  readonly replaced: readonly string[]
  readonly items: readonly string[]
  readonly waiting: readonly string[]
  readonly closed: boolean
}

const misses: number[] = []
const recent = (times: readonly number[], span: number, now: number) =>
  times.filter((t) => t > now - span)

const sealedPart = Schema.Struct({
  enc: Schema.String.check(Schema.isMaxLength(256)),
  ct: Schema.String.check(Schema.isMaxLength(16_384)),
})
const decodeSent = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ fields: Schema.Record(Schema.String, sealedPart) })),
)

const PRIVATE = {
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
}

const json = (status: number, body: unknown): Reply => ({
  status,
  body: JSON.stringify(body),
  headers: { ...PRIVATE, "Content-Type": "application/json; charset=utf-8" },
})

/** A value as it's kept: trimmed, and only what a key, a token or a note can be. */
const cleaned = (value: string, lines: boolean) => {
  const v = value.trim()
  if (v === "" || v.length > MOST_CHARS) {
    return null
  }
  // oxlint-disable-next-line no-control-regex -- control characters are what it refuses
  const bad = lines ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u : /[\u0000-\u001F\u007F]/u
  return bad.test(v) ? null : v
}

/** The item `name`, made with `make` when there's none, with `field` set to `value`. */
const fill = async (
  v: Vault,
  r: Kept,
  make: { name: string; title: string; kind: Kind; field: string; label: string },
  value: string,
  again: boolean,
) => {
  const existing = [...v.items.values()].find((i) => i.name === make.name && i.trashed === 0)
  let item: Item
  if (existing) {
    item = existing
  } else {
    const made = await ops.save(
      v,
      {
        kind: make.kind,
        title: make.title,
        name: make.name,
        ...(r.tags.length > 0 && { tags: r.tags }),
        ...(r.folder !== "" && { folder: r.folder }),
        ...(r.spaces.length > 0 && { spaces: r.spaces }),
      },
      "request",
    )
    const found = v.items.get(ItemId.make(made.saved.id))
    if (!found) {
      throw new Error("The new item didn't keep")
    }
    item = found
  }
  const known = item.fields.find((f) => f.id === make.field)
  const notes = make.field === NOTES && known === undefined
  const next: Item = notes
    ? { ...item, notes: value, updated: Date.now() }
    : {
        ...item,
        fields: known
          ? item.fields.map((f) => (f.id === make.field ? { ...f, value } : f))
          : [...item.fields, { id: make.field, label: make.label, type: "concealed", value }],
        updated: Date.now(),
      }
  await store.writeItem(v, next)
  store.record(v, {
    item: item.id,
    name: item.name,
    field: make.field,
    use: again ? "replace" : "save",
    who: "request",
    space: r.spaces[0] ?? "",
    why: r.title,
    target: hashOf(r.token),
    ok: true,
    reason: "",
  })
  return item.name
}

/**
 * The webhook: GET `?r=<token>` is the page, POST its sealed values. Answers the reply, and what came
 * when something did.
 */
export const handle = async (
  v: Vault,
  post: Post,
  now = Date.now(),
): Promise<{ reply: Reply; received?: Received }> => {
  const token = post.query.r ?? ""
  const found = /^[\w-]{32}$/u.test(token) ? await read(v, idOf(token)) : null
  if (found?.token !== token) {
    misses.push(now)
    misses.splice(0, misses.length - MISSES_PER_MINUTE * 2)
    const many = recent(misses, 60_000, now).length > MISSES_PER_MINUTE
    return { reply: many ? json(429, { error: "Too many tries" }) : html(404, missing) }
  }
  if (recent(misses, 60_000, now).length > MISSES_PER_MINUTE) {
    return { reply: json(429, { error: "Too many tries, wait a minute" }) }
  }
  const r = await lapse(v, found, now)
  if (r.closed > 0) {
    return {
      reply:
        post.method === "GET"
          ? html(410, configOf(v, r))
          : json(410, { error: "This link is closed" }),
    }
  }
  if (post.method === "GET") {
    return { reply: html(200, configOf(v, r)) }
  }
  if (post.method !== "POST") {
    return { reply: json(405, { error: "Not allowed" }) }
  }
  if (recent(r.posts, 3_600_000, now).length >= POSTS_PER_HOUR || r.posts.length >= POSTS_EVER) {
    return { reply: json(429, { error: "Too many sends from this link, try again in an hour" }) }
  }
  const counted: Kept = { ...r, posts: [...r.posts, now] }
  await keep(v, counted)
  const sent = decodeSent(post.body)
  if (sent._tag === "None") {
    return { reply: json(400, { error: "That didn't read as a sealed send" }) }
  }
  const binding = idOf(r.token)
  const notesItem = counted.notesItem ?? ""
  const opened: { id: string; value: string }[] = []
  for (const [id, sealed] of Object.entries(sent.value.fields)) {
    const f = counted.fields.find((x) => x.id === id)
    const isNotes = id === NOTES && notesItem !== ""
    if (!isNotes && f === undefined) {
      continue
    }
    let value: string | null = null
    try {
      value = cleaned(
        await openFrom(counted.secretKey, binding, id, sealed),
        isNotes || f?.kind === "note",
      )
    } catch {
      value = null
    }
    if (value === null) {
      return {
        reply: json(400, { error: `${f?.label ?? "Notes"} didn't come through, please try again` }),
      }
    }
    opened.push({ id, value })
  }
  if (opened.length === 0) {
    return { reply: json(400, { error: "Nothing to save" }) }
  }
  const items: string[] = []
  const labels: string[] = []
  const replaced: string[] = []
  const got = new Map<string, number>()
  await ops.serial(async () => {
    for (const o of opened) {
      const f = counted.fields.find((x) => x.id === o.id)
      const again = f ? f.got > 0 : (counted.notesGot ?? 0) > 0
      const name = f
        ? await fill(
            v,
            counted,
            { name: f.item, title: f.title, kind: f.kind, field: f.field, label: f.label },
            o.value,
            again,
          )
        : await fill(
            v,
            counted,
            {
              name: notesItem,
              title: `Notes: ${counted.title}`,
              kind: "note",
              field: NOTES,
              label: "Notes",
            },
            o.value,
            again,
          )
      items.push(name)
      labels.push(f?.label ?? "Notes")
      if (again) {
        replaced.push(f?.label ?? "Notes")
      }
      got.set(f?.id ?? NOTES, now)
    }
    ops.touched(v)
  })
  const fields = counted.fields.map((f) => ({ ...f, got: got.get(f.id) ?? f.got }))
  const waiting = fields.filter((f) => f.got === 0).map((f) => f.label)
  const notesGot = got.get(NOTES) ?? counted.notesGot
  await keep(v, { ...counted, fields, ...(notesGot !== undefined && { notesGot }) })
  const saved = Object.fromEntries(got)
  return {
    reply: json(200, { received: labels, saved }),
    received: { title: r.title, received: labels, replaced, items, waiting, closed: false },
  }
}

/** What the user is told of a send: which fields were saved, and which replaced an earlier one. */
export const alertOf = (r: Received) => {
  const fresh = r.received.filter((l) => !r.replaced.includes(l))
  const said = [
    ...(fresh.length > 0 ? [`Saved: ${fresh.join(", ")}`] : []),
    ...(r.replaced.length > 0 ? [`Replaced: ${r.replaced.join(", ")}`] : []),
  ]
  return { title: r.title, text: said.join(". ") }
}

/** Forgets wrong links counted (tests). */
export const resetMisses = () => {
  misses.length = 0
}

// ——— What the page is ———

/** The page's brand: the one it picked, or for one made before brands, the one named as asking. */
const brandFor = (v: Vault, r: Kept): Brand => {
  if (r.brand !== undefined) {
    return brandOf(v.at, r.brand)
  }
  const from = r.from ?? ""
  return brandNamed(v.at, from) ?? { ...NEUTRAL, name: from, site: r.site ?? "" }
}

/** A footer link only when it's https: or mailto: (one kept by an older request is unchecked). */
const safeSite = (site: string) => {
  const url = URL.parse(site)
  return url?.protocol === "https:" || url?.protocol === "mailto:" ? url.href : ""
}

const configOf = (v: Vault, r: Kept): PageConfig => {
  const b = brandFor(v, r)
  const fields: PageField[] = r.fields.map((f) => ({
    id: f.id,
    label: f.label,
    help: f.hint,
    input: f.kind === "note" ? "text" : "secret",
    optional: f.optional !== false,
    saved: f.got,
  }))
  const notes: PageField[] =
    (r.notesItem ?? "") === ""
      ? []
      : [
          {
            id: NOTES,
            label: "Notes",
            help: "",
            input: "text",
            optional: true,
            saved: r.notesGot ?? 0,
          },
        ]
  return {
    state: r.closed > 0 ? "closed" : "open",
    brand: {
      name: b.name,
      logo: b.logo,
      accent: b.accent,
      footer: b.footer,
      site: safeSite(b.site),
    },
    title: r.title,
    message: r.message,
    fields: r.closed > 0 ? [] : [...fields, ...notes],
    ends: r.expires,
    key: r.closed > 0 ? "" : r.key,
    binding: r.closed > 0 ? "" : idOf(r.token),
  }
}

const missing: PageConfig = {
  state: "missing",
  brand: { name: "", logo: "", accent: "", footer: "", site: "" },
  title: "",
  message: "",
  fields: [],
  ends: 0,
  key: "",
  binding: "",
}

/** The page's build (scripts/request-page.ts): its script, its styles and the sources' digest. */
const Built = Schema.Struct({ js: Schema.String, css: Schema.String, source: Schema.String })
const decodeBuilt = Schema.decodeUnknownSync(Schema.fromJsonString(Built))
let built: typeof Built.Type | null = null
export const pageBuild = () => {
  built ??= decodeBuilt(readFileSync(new URL("request-page.json", import.meta.url), "utf-8"))
  return built
}

const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")

const html = (status: number, cfg: PageConfig): Reply => {
  const { js, css } = pageBuild()
  const script = createHash("sha256").update(js).digest("base64")
  const data = JSON.stringify(cfg).replaceAll("<", "\\u003c")
  const title = { open: cfg.title, closed: "Link closed", missing: "Link not found" }[cfg.state]
  return {
    status,
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${css}</style></head><body><div id="root"></div><script type="application/json" id="cfg">${data}</script><script>${js}</script></body></html>`,
    headers: {
      ...PRIVATE,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${script}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  }
}
