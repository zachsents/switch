// Secret requests: a link someone outside Switch opens in any browser, with no sign-in, to send the
// user secrets (an API key, a token) straight into the vault. The page seals each value in the
// browser (switch-ext-kit's HPKE, the same as a sealed ask) to a one-time key only this extension
// holds, so what crosses the public proxy, the core and its webhook relay is ciphertext; it's opened
// here and written into the items the request names. Nothing it opens is logged, recorded or said:
// the event and the audit name only which fields came.
//
// The link is the extension's webhook address (`SWITCH_HOOK_URL`, the core's `/in/secrets/<token>`)
// with `?r=<request token>`, on `SECRETS_LINK_ORIGIN` when it's set (the address the public sees the
// core's `/in/secrets` at, when that isn't the hooks address, such as the standard https port). A request is kept sealed under the vault key in the asks table as
// `request:<hash of its token>`, so the token isn't in the file in the clear. Each field takes one
// answer: once it has one the link won't change it. A request closes once every field has its
// answer, when it expires (14 days unless asked otherwise), or when it's closed; its key is
// forgotten then. Posts to one are limited, and so are wrong links.
import { createHash, randomBytes } from "node:crypto"

import { Schema } from "effect"

import { newKeyPair, openFrom } from "./crypto.ts"
import type { Item, Kind } from "./model.ts"
import { isName, ItemId, KINDS, TEMPLATES } from "./model.ts"
import * as ops from "./ops.ts"
import * as store from "./store.ts"
import type { Vault } from "./store.ts"

const DAY = 86_400_000
/** How long a request lasts unless asked otherwise, and the most it may. */
export const DEFAULT_DAYS = 14
const MOST_DAYS = 120
/** Posts one request takes: in an hour, and ever. */
const POSTS_PER_HOUR = 10
const POSTS_EVER = 40
/** Wrong links any one minute, past which every unknown one is turned away for a while. */
const MISSES_PER_MINUTE = 30
/** The longest value a field takes, in characters. */
const MOST_CHARS = 8000
const MOST_FIELDS = 12
const NOTES = "notes"

const Field = Schema.Struct({
  /** What the page calls it ("Production API key"). */
  label: Schema.String,
  /** The vault item it goes into, by name: made when there's none. */
  item: Schema.String,
  /** That item's title when it's made. */
  title: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.Literals(KINDS)),
  /** The item's field it fills; the kind's main secret when left out. */
  field: Schema.optionalKey(Schema.String),
  /** A line under it on the page ("Header X-Api-Key"). */
  hint: Schema.optionalKey(Schema.String),
})

export const RequestInput = Schema.Struct({
  /** The page's heading. */
  title: Schema.String,
  /** Who's asking, as the page says it ("Alpine Intelligence"). */
  from: Schema.String,
  /** A short paragraph under the heading. */
  message: Schema.optionalKey(Schema.String),
  fields: Schema.Array(Field),
  /** A box for notes too, kept in a note item of this name. */
  notes_item: Schema.optionalKey(Schema.String),
  /** Days it stays open; an ISO date for an end of its own. */
  days: Schema.optionalKey(Schema.Finite),
  until: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  folder: Schema.optionalKey(Schema.String),
  /** The spaces the items it makes are used from. */
  spaces: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A link on the page's footer (the asker's site), opened in a new tab. */
  site: Schema.optionalKey(Schema.String),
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
  /** When it came; 0 while it hasn't. */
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
  from: Schema.String,
  message: Schema.String,
  site: Schema.String,
  fields: Schema.Array(KeptField),
  notesItem: Schema.String,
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

/** A request's link, from the extension's webhook address. */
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

const fieldOf = (kind: Kind, given: string | undefined) => {
  const id = given ?? TEMPLATES[kind][0]?.[0] ?? "credential"
  return id
}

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
  const fields = input.fields.map((f, i): KeptField => {
    const name = f.item.trim().toLowerCase()
    if (!isName(name)) {
      throw new Error(`${f.item} isn't an item name: lowercase letters, digits and . _ / @ -`)
    }
    const kind = f.kind ?? "api-key"
    return {
      id: `f${i + 1}`,
      label: f.label,
      hint: f.hint ?? "",
      item: name,
      title: f.title ?? f.label,
      kind,
      field: fieldOf(kind, f.field),
      got: 0,
    }
  })
  const notesItem = input.notes_item?.trim().toLowerCase() ?? ""
  if (notesItem !== "" && !isName(notesItem)) {
    throw new Error(`${input.notes_item ?? ""} isn't an item name`)
  }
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
    title: input.title,
    from: input.from,
    message: input.message ?? "",
    site: input.site ?? "",
    fields,
    notesItem,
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
  title: r.title,
  ...(base !== null && r.closed === 0 && { link: linkOf(base, r.token) }),
  created: new Date(r.created).toISOString(),
  expires: new Date(r.expires).toISOString(),
  ...(r.closed > 0 && { closed: new Date(r.closed).toISOString(), why: r.why }),
  fields: r.fields.map((f) => ({
    label: f.label,
    item: `${f.item}${f.field === TEMPLATES[f.kind][0]?.[0] ? "" : `.${f.field}`}`,
    received: f.got > 0 ? new Date(f.got).toISOString() : false,
  })),
  ...(r.notesItem !== "" && { notes: r.notesItem }),
})

/** Every request, newest first, with what each has had (never a value). */
export const list = async (v: Vault, base: string | null, now = Date.now()) => {
  const out = []
  for (const r of await all(v)) {
    out.push(summary(await lapse(v, r, now), base))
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

/** Closes a request by its title or link. */
export const shut = async (v: Vault, which: string, base: string | null, now = Date.now()) => {
  const want = which.trim()
  const every = await all(v)
  const found = every.find(
    (r) => r.closed === 0 && (r.title === want || want.endsWith(`r=${r.token}`)),
  )
  if (!found) {
    throw new Error(`No open request is ${want}`)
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

const html = (status: number, page: { body: string; script: string }): Reply => {
  const hash = createHash("sha256").update(page.script).digest("base64")
  return {
    status,
    body: page.body,
    headers: {
      ...PRIVATE,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  }
}

/** A value as it's kept: trimmed, and only what a key, a token or a note can be. */
const cleaned = (value: string, notes: boolean) => {
  const v = value.trim()
  if (v === "" || v.length > MOST_CHARS) {
    return null
  }
  // oxlint-disable-next-line no-control-regex -- control characters are what it refuses
  const bad = notes ? /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u : /[\u0000-\u001F\u007F]/u
  return bad.test(v) ? null : v
}

/** The item `name`, made with `make` when there's none, with `field` set to `value`. */
const fill = async (
  v: Vault,
  r: Kept,
  make: { name: string; title: string; kind: Kind; field: string; label: string },
  value: string,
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
    use: "save",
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
    return { reply: many ? json(429, { error: "Too many tries" }) : html(404, gonePage(false)) }
  }
  if (recent(misses, 60_000, now).length > MISSES_PER_MINUTE) {
    return { reply: json(429, { error: "Too many tries, wait a minute" }) }
  }
  const r = await lapse(v, found, now)
  if (r.closed > 0) {
    return {
      reply:
        post.method === "GET"
          ? html(410, gonePage(true))
          : json(410, { error: "This link is closed" }),
    }
  }
  if (post.method === "GET") {
    return { reply: html(200, page(r)) }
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
  const opened: { id: string; value: string }[] = []
  for (const [id, sealed] of Object.entries(sent.value.fields)) {
    const f = counted.fields.find((x) => x.id === id)
    const isNotes = id === NOTES && counted.notesItem !== ""
    if (!isNotes && (f === undefined || f.got > 0)) {
      continue
    }
    let value: string | null = null
    try {
      value = cleaned(await openFrom(counted.secretKey, binding, id, sealed), isNotes)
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
    return { reply: json(400, { error: "Nothing new to send" }) }
  }
  const items: string[] = []
  const labels: string[] = []
  const got = new Map<string, number>()
  await ops.serial(async () => {
    for (const o of opened) {
      const f = counted.fields.find((x) => x.id === o.id)
      const name = f
        ? await fill(
            v,
            counted,
            { name: f.item, title: f.title, kind: f.kind, field: f.field, label: f.label },
            o.value,
          )
        : await fill(
            v,
            counted,
            {
              name: counted.notesItem,
              title: `Notes: ${counted.title}`,
              kind: "note",
              field: NOTES,
              label: "Notes",
            },
            o.value,
          )
      items.push(name)
      labels.push(f?.label ?? "Notes")
      if (f) {
        got.set(f.id, now)
      }
    }
    ops.touched(v)
  })
  const fields = counted.fields.map((f) => ({ ...f, got: got.get(f.id) ?? f.got }))
  const waiting = fields.filter((f) => f.got === 0).map((f) => f.label)
  const after: Kept = { ...counted, fields }
  const final = waiting.length === 0 ? await close(v, after, "complete", now) : after
  if (final === after) {
    await keep(v, after)
  }
  return {
    reply: json(200, { received: labels, waiting, closed: waiting.length === 0 }),
    received: {
      title: r.title,
      received: labels,
      items,
      waiting,
      closed: waiting.length === 0,
    },
  }
}

/** Forgets wrong links counted (tests). */
export const resetMisses = () => {
  misses.length = 0
}

// ——— What the page is ———

const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--ink:#0b1b2b;--ink2:#4a5868;--line:#d9dee5;--accent:#1f4e79;--go:#13804f;--bad:#b3261e}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--card:#161b22;--ink:#e6edf3;--ink2:#9aa7b4;--line:#30363d;--accent:#6ea8dc;--go:#3fb37f;--bad:#f2867c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:560px;margin:0 auto;padding:32px 20px 48px}
.brand{font-weight:700;letter-spacing:.02em;color:var(--accent);font-size:15px;margin-bottom:20px}
.brand span{color:var(--ink2);font-weight:500}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:22px;line-height:1.3;margin:0 0 8px}
p{margin:0 0 16px;color:var(--ink2)}
label{display:block;font-weight:600;margin:18px 0 4px}
.hint{font-size:13px;color:var(--ink2);margin:0 0 6px}
.row{display:flex;gap:8px}
input,textarea{flex:1;width:100%;font:15px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:10px 12px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink)}
textarea{font-family:inherit;min-height:80px;resize:vertical}
input:focus,textarea:focus{outline:2px solid var(--accent);outline-offset:-1px}
button{font-family:inherit;font-size:15px;font-weight:600;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:10px 12px;cursor:pointer}
button.send{width:100%;margin-top:24px;background:var(--accent);border-color:var(--accent);color:#fff;padding:12px}
button:disabled{opacity:.6;cursor:default}
.got{color:var(--go);font-weight:600;font-size:14px;padding:10px 0}
.lock{font-size:13px;color:var(--ink2);margin-top:16px}
.out{margin-top:16px;font-weight:600}
.out.ok{color:var(--go)}.out.bad{color:var(--bad)}
footer{margin-top:20px;font-size:13px;color:var(--ink2);text-align:center}
footer a{color:var(--ink2)}
`

const shell = (title: string, inner: string, script: string) => ({
  body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${inner}</main>${script === "" ? "" : `<script>${script}</script>`}</body></html>`,
  script,
})

const gonePage = (closed: boolean) =>
  shell(
    "Link closed",
    `<div class="card"><h1>${closed ? "This link is closed" : "This link doesn't work"}</h1><p>${closed ? "It has everything it asked for, or it expired. If you still need to send something, ask the person who sent you the link for a new one." : "Check that you copied the whole link, or ask the person who sent it for a new one."}</p></div>`,
    "",
  )

/**
 * The browser's half: HPKE base mode as switch-ext-kit's sealed.ts makes it (DHKEM(X25519,
 * HKDF-SHA256), HKDF-SHA256, AES-256-GCM, info "switch-sealed-v1\0<binding>\0<field>"), on WebCrypto
 * alone, then one POST of only the sealed values to this same address.
 */
export const SEAL_JS = `const te=new TextEncoder(),S=crypto.subtle;
const cat=(...a)=>{const o=new Uint8Array(a.reduce((n,p)=>n+p.length,0));let i=0;for(const p of a){o.set(p,i);i+=p.length}return o};
const u16=n=>new Uint8Array([(n>>8)&255,n&255]);
const b64=b=>{let s="";for(const x of b)s+=String.fromCharCode(x);return btoa(s)};
const unb64=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const hmac=async(k,d)=>{const key=await S.importKey("raw",k.length===0?new Uint8Array(32):k,{name:"HMAC",hash:"SHA-256"},false,["sign"]);return new Uint8Array(await S.sign("HMAC",key,d))};
const V=te.encode("HPKE-v1");
const ext=(suite,salt,label,ikm)=>hmac(salt,cat(V,suite,te.encode(label),ikm));
const exp=async(suite,prk,label,info,len)=>(await hmac(prk,cat(u16(len),V,suite,te.encode(label),info,new Uint8Array([1])))).slice(0,len);
const KS=cat(te.encode("KEM"),u16(32)),SU=cat(te.encode("HPKE"),u16(32),u16(1),u16(2)),E=new Uint8Array(0);
const info=f=>cat(te.encode("switch-sealed-v1"),new Uint8Array([0]),te.encode(cfg.binding),new Uint8Array([0]),te.encode(f));
async function seal(f,text){
  const rcp=unb64(cfg.key);
  const eph=await S.generateKey({name:"X25519"},true,["deriveBits"]);
  const enc=new Uint8Array(await S.exportKey("raw",eph.publicKey));
  const pub=await S.importKey("raw",rcp,{name:"X25519"},true,[]);
  const dh=new Uint8Array(await S.deriveBits({name:"X25519",public:pub},eph.privateKey,256));
  const shared=await exp(KS,await ext(KS,E,"eae_prk",dh),"shared_secret",cat(enc,rcp),32);
  const ctx=cat(new Uint8Array([0]),await ext(SU,E,"psk_id_hash",E),await ext(SU,E,"info_hash",info(f)));
  const sec=await ext(SU,shared,"secret",E);
  const key=await S.importKey("raw",await exp(SU,sec,"key",ctx,32),"AES-GCM",false,["encrypt"]);
  const nonce=await exp(SU,sec,"base_nonce",ctx,12);
  const ct=new Uint8Array(await S.encrypt({name:"AES-GCM",iv:nonce},key,te.encode(text)));
  return {enc:b64(enc),ct:b64(ct)};
}`

const SCRIPT = `(()=>{
const cfg=JSON.parse(document.getElementById("cfg").textContent);
${SEAL_JS}
const out=document.getElementById("out"),btn=document.getElementById("send");
const say=(t,ok)=>{out.textContent=t;out.className="out "+(ok?"ok":"bad")};
for(const b of document.querySelectorAll("button[data-show]")){b.addEventListener("click",()=>{const i=document.getElementById(b.dataset.show);const hide=i.type==="text";i.type=hide?"password":"text";b.textContent=hide?"Show":"Hide"})}
btn.addEventListener("click",async()=>{
  const boxes=[...document.querySelectorAll("[data-field]")].filter(x=>!x.disabled&&x.value.trim()!=="");
  if(boxes.length===0){say("Paste at least one value first.",false);return}
  btn.disabled=true;say("Encrypting and sending...",true);
  try{
    const fields={};
    for(const b of boxes){fields[b.dataset.field]=await seal(b.dataset.field,b.value.trim())}
    const res=await fetch(location.href,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({fields}),credentials:"omit",cache:"no-store",referrerPolicy:"no-referrer"});
    let ans={};try{ans=await res.json()}catch{}
    if(!res.ok){say(ans.error||"That didn't go through. Please try again.",false);btn.disabled=false;return}
    for(const b of boxes){b.value="";if(b.dataset.field!=="notes"){b.disabled=true;b.placeholder="Received";const s=document.querySelector('[data-show="'+b.id+'"]');if(s)s.remove()}}
    say("Received: "+ans.received.join(", ")+"."+(ans.closed?" That's everything. You can close this page.":" You can come back to this link later for the rest."),true);
    btn.disabled=!!ans.closed;
  }catch(e){
    say("Your browser couldn't encrypt this. Please use a current Chrome, Edge, Safari or Firefox.",false);btn.disabled=false;
  }
});
})();`

const page = (r: Kept) => {
  const fields = r.fields
    .map((f) => {
      const box = `in-${f.id}`
      const control =
        f.got > 0
          ? `<div class="got">Received</div>`
          : `<div class="row"><input id="${box}" data-field="${f.id}" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Paste here"><button type="button" data-show="${box}">Show</button></div>`
      return `<label for="${box}">${esc(f.label)}</label>${f.hint === "" ? "" : `<div class="hint">${esc(f.hint)}</div>`}${control}`
    })
    .join("")
  const notes =
    r.notesItem === ""
      ? ""
      : `<label for="in-notes">Notes</label><div class="hint">Optional. Anything we should know.</div><textarea id="in-notes" data-field="notes" placeholder="Optional"></textarea>`
  const waiting = r.fields.some((f) => f.got === 0)
  const cfg = JSON.stringify({ key: r.key, binding: idOf(r.token) }).replaceAll("<", "\\u003c")
  const ends = new Date(r.expires).toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  })
  const site =
    r.site === ""
      ? esc(r.from)
      : `<a href="${esc(r.site)}" target="_blank" rel="noopener noreferrer">${esc(r.from)}</a>`
  return shell(
    r.title,
    `<div class="brand">${esc(r.from)} <span>· Secure send</span></div>
<div class="card"><h1>${esc(r.title)}</h1>${r.message === "" ? "" : `<p>${esc(r.message)}</p>`}
<p>Every field is optional. Send what you have now and come back to this link later for the rest.</p>
${fields}${notes}
<button type="button" class="send" id="send"${waiting ? "" : " disabled"}>Send securely</button>
<div id="out" class="out" role="status" aria-live="polite"></div>
<div class="lock">Your browser encrypts each value before it leaves this page. Only ${esc(r.from)}'s vault can decrypt it. Nothing goes by email. This link stops working on ${ends}, or once every field is received.</div></div>
<footer>${site}</footer>
<script type="application/json" id="cfg">${cfg}</script>`,
    SCRIPT,
  )
}
