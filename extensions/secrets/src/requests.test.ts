// A secret request end to end, against a vault in a folder of its own: the page's own sealing code
// (run here as the browser runs it) seals each value, the post opens into the items it names, and no
// value shows up anywhere but those items: not in the reply, the event, the audit, a log line or
// the vault's file.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { seal } from "../app/request/seal.ts"
import * as brands from "./brands.ts"
import { keysOf, newKeyPair, newVaultKey } from "./crypto.ts"
import type { PageConfig } from "./request-config.ts"
import { pageSource } from "./request-source.ts"
import {
  alertOf,
  baseOf,
  handle,
  list,
  open,
  pageBuild,
  publicBase,
  resetMisses,
  shut,
} from "./requests.ts"
import type { Post } from "./requests.ts"
import { audit, keepAsk, openDb, seedGrants } from "./store.ts"
import type { Vault } from "./store.ts"

const BASE = "https://hooks.example.ts.net/in/secrets/0123456789abcdef"
const PROD_KEY = "dummy-prod-key-alpha"
const DEV_KEY = "dummy-dev-key-bravo"
const TOKEN = "dummy-bearer-token-charlie"
const NOTE = "dummy note: the dev box is back Feb 2"
const VALUES = [PROD_KEY, DEV_KEY, TOKEN, NOTE]
const NEW_KEY = "dummy-prod-key-delta"

let folder = ""
let v: Vault

beforeAll(async () => {
  folder = mkdtempSync(path.join(tmpdir(), "secrets-requests-"))
  const pair = await newKeyPair()
  v = {
    db: openDb(folder),
    at: folder,
    keys: await keysOf("vault-test", 1, newVaultKey()),
    extensionKey: pair.key,
    extensionSecret: pair.secretKey,
    items: new Map(),
  }
  seedGrants(v)
  brands.save(folder, {
    id: "example",
    name: "Example Co",
    logo: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>',
    accent: "#1F4E79",
    site: "https://example.com",
  })
})

afterAll(() => {
  v.db.close()
  rmSync(folder, { recursive: true, force: true })
})

beforeEach(() => {
  resetMisses()
})

const request = async (now = Date.now()) =>
  await open(
    v,
    {
      title: "Send us the API credentials",
      brand: "example",
      fields: [
        { label: "Production API key", item: "acme/api-key-prod", help: "Header X-Api-Key" },
        { label: "Development API key", item: "acme/api-key-dev" },
        { label: "Production token", item: "acme/token-prod" },
        { label: "Notes", item: "acme/request-notes", kind: "note", optional: true },
      ],
      tags: ["acme"],
      spaces: ["acme-space"],
    },
    BASE,
    now,
  )

const tokenOf = (link: string) => new URL(link).searchParams.get("r") ?? ""

/** The page's own config, and its seal() bound to it, run as the browser runs it. */
const pageOf = async (token: string) => {
  const got = await handle(v, { method: "GET", query: { r: token }, body: "" })
  const cfgText = /<script type="application\/json" id="cfg">(?<cfg>.*?)<\/script>/u.exec(
    got.reply.body,
  )?.groups?.cfg
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- what the page reads, as it reads it
  const cfg = JSON.parse(cfgText ?? "null") as PageConfig
  return {
    reply: got.reply,
    cfg,
    seal: async (field: string, text: string) => await seal(cfg.key, cfg.binding, field, text),
  }
}

/** Everything printed while `run` runs. */
const printed = async <A>(run: () => Promise<A>) => {
  const lines: string[] = []
  const keep =
    () =>
    (...a: unknown[]) => {
      lines.push(a.map(String).join(" "))
    }
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info }
  const write = process.stderr.write.bind(process.stderr)
  const out = process.stdout.write.bind(process.stdout)
  console.log = keep()
  console.error = keep()
  console.warn = keep()
  console.info = keep()
  process.stderr.write = (chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  }
  process.stdout.write = (chunk: string | Uint8Array) => {
    lines.push(String(chunk))
    return true
  }
  try {
    return { result: await run(), lines }
  } finally {
    Object.assign(console, saved)
    process.stderr.write = write
    process.stdout.write = out
  }
}

const post = (token: string, fields: Record<string, unknown>): Post => ({
  method: "POST",
  query: { r: token },
  body: JSON.stringify({ fields }),
})

const valueOf = (name: string, field: string) => {
  const item = [...v.items.values()].find((i) => i.name === name)
  return field === "notes" ? item?.notes : item?.fields.find((f) => f.id === field)?.value
}

/** A field as requests made before brands kept it. */
const oldField = (id: string, label: string, item: string) => ({
  id,
  label,
  hint: "",
  item,
  title: label,
  kind: "api-key",
  field: "credential",
  got: 0,
})

describe("a secret request", () => {
  test("its page is locked down and seals in the browser", async () => {
    const made = await request()
    expect(made.link.startsWith(`${BASE}?r=`)).toBe(true)
    const { reply, cfg } = await pageOf(tokenOf(made.link))
    expect(reply.status).toBe(200)
    expect(cfg.brand.name).toBe("Example Co")
    expect(cfg.brand.accent).toBe("#1f4e79")
    expect(cfg.fields.map((f) => [f.label, f.input, f.optional])).toEqual([
      ["Production API key", "secret", false],
      ["Development API key", "secret", false],
      ["Production token", "secret", false],
      ["Notes", "text", true],
    ])
    const script = /<script>(?<js>.*)<\/script><\/body>/su.exec(reply.body)?.groups?.js ?? ""
    expect(script).toBe(pageBuild().js)
    expect(reply.headers["Content-Security-Policy"]).toContain(
      `script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`,
    )
    expect(reply.headers["Content-Security-Policy"]).toContain("default-src 'none'")
    expect(reply.headers["Content-Security-Policy"]).toContain("connect-src 'self'")
    expect(reply.headers["Referrer-Policy"]).toBe("no-referrer")
    expect(reply.headers["Cache-Control"]).toBe("no-store")
  })

  test("its page is built from the sources as they are", () => {
    expect(pageBuild().source).toBe(pageSource(path.resolve(import.meta.dir, "..")))
  })

  test("its link is the standard https address", () => {
    expect(publicBase("https://host.example.ts.net:10000/in/secrets/abc")).toBe(
      "https://host.example.ts.net/in/secrets/abc",
    )
    expect(publicBase("http://127.0.0.1:4872/in/secrets/abc")).toBe(
      "http://127.0.0.1:4872/in/secrets/abc",
    )
  })

  test("its link is on the public origin given, else the hooks address", () => {
    const hook = "https://hooks.example.ts.net:10000/in/secrets/0123456789abcdef"
    expect(baseOf(hook, "")).toBe(hook)
    expect(baseOf(hook, "https://hooks.example.ts.net")).toBe(
      "https://hooks.example.ts.net/in/secrets/0123456789abcdef",
    )
    expect(baseOf(hook, "https://send.example.com/")).toBe(
      "https://send.example.com/in/secrets/0123456789abcdef",
    )
    expect(baseOf(null, "https://send.example.com")).toBe(null)
  })

  test("values land in their items and nowhere else", async () => {
    const made = await request()
    const token = tokenOf(made.link)
    const { seal: sealIt } = await pageOf(token)
    const sent = post(token, {
      f1: await sealIt("f1", PROD_KEY),
      f3: await sealIt("f3", ` ${TOKEN}\n`),
      f4: await sealIt("f4", NOTE),
    })
    const { result, lines } = await printed(async () => await handle(v, sent))
    expect(result.reply.status).toBe(200)
    expect(result.received?.items).toEqual([
      "acme/api-key-prod",
      "acme/token-prod",
      "acme/request-notes",
    ])
    expect(result.received?.waiting).toEqual(["Development API key"])
    expect(valueOf("acme/api-key-prod", "credential")).toBe(PROD_KEY)
    expect(valueOf("acme/token-prod", "credential")).toBe(TOKEN)
    expect(valueOf("acme/request-notes", "notes")).toBe(NOTE)

    // Never logged, answered, recorded or kept in the clear.
    const said = [
      ...lines,
      JSON.stringify(result.reply),
      JSON.stringify(result.received),
      JSON.stringify(audit(v, null, 500)),
      JSON.stringify(await list(v, BASE)),
      sent.body,
    ].join("\n")
    const files = readdirSync(folder)
      .map((f) => readFileSync(path.join(folder, f)).toString("latin1"))
      .join("\n")
    for (const value of VALUES) {
      expect(said).not.toContain(value)
      expect(files).not.toContain(value)
    }
    expect(files).not.toContain(token)

    // Every field in doesn't close it: the link stays open.
    const last = await handle(v, post(token, { f2: await sealIt("f2", DEV_KEY) }))
    expect(last.received?.closed).toBe(false)
    expect(last.received?.waiting).toEqual([])
    expect(valueOf("acme/api-key-dev", "credential")).toBe(DEV_KEY)

    // Opened again, it shows which fields are saved and when, and no value anywhere in the page.
    const reopened = await pageOf(token)
    expect(reopened.reply.status).toBe(200)
    expect(reopened.cfg.fields.map((f) => f.saved > 0)).toEqual([true, true, true, true])
    for (const value of VALUES) {
      expect(reopened.reply.body).not.toContain(value)
    }

    // A field sent again replaces what its item holds, audited as a replace, and says so.
    const { result: again, lines: againLines } = await printed(
      async () => await handle(v, post(token, { f1: await sealIt("f1", NEW_KEY) })),
    )
    expect(again.reply.status).toBe(200)
    expect(again.received?.replaced).toEqual(["Production API key"])
    expect(valueOf("acme/api-key-prod", "credential")).toBe(NEW_KEY)
    const replaces = audit(v, null, 500).filter(
      (a) => a.use === "replace" && a.name === "acme/api-key-prod",
    )
    expect(replaces).toHaveLength(1)
    if (again.received === undefined) {
      throw new Error("Nothing was received")
    }
    const alert = alertOf(again.received)
    expect(alert).toEqual({
      title: "Send us the API credentials",
      text: "Replaced: Production API key",
    })
    const after = await pageOf(token)
    const saidAgain = [
      ...againLines,
      JSON.stringify(again.reply),
      JSON.stringify(again.received),
      JSON.stringify(alert),
      JSON.stringify(audit(v, null, 500)),
      JSON.stringify(await list(v, BASE)),
      after.reply.body,
    ].join("\n")
    const filesAgain = readdirSync(folder)
      .map((f) => readFileSync(path.join(folder, f)).toString("latin1"))
      .join("\n")
    for (const value of [...VALUES, NEW_KEY]) {
      expect(saidAgain).not.toContain(value)
      expect(filesAgain).not.toContain(value)
    }
  })

  test("a value sealed for another field or request doesn't open", async () => {
    const first = await request()
    const second = await request()
    const one = tokenOf(first.link)
    const two = tokenOf(second.link)
    const { seal: sealOne } = await pageOf(one)
    const swapped = await handle(v, post(two, { f1: await sealOne("f1", "dummy-x") }))
    expect(swapped.reply.status).toBe(400)
    const crossed = await handle(v, post(one, { f2: await sealOne("f1", "dummy-y") }))
    expect(crossed.reply.status).toBe(400)
  })

  test("wrong links, too many sends and its end are refused", async () => {
    const wrong = await handle(v, { method: "GET", query: { r: "x".repeat(32) }, body: "" })
    expect(wrong.reply.status).toBe(404)
    for (let i = 0; i < 31; i += 1) {
      await handle(v, { method: "GET", query: { r: `${i}`.padStart(32, "y") }, body: "" })
    }
    const flood = await handle(v, { method: "GET", query: { r: "z".repeat(32) }, body: "" })
    expect(flood.reply.status).toBe(429)
    resetMisses()

    const busyOne = await request()
    const token = tokenOf(busyOne.link)
    for (let i = 0; i < 30; i += 1) {
      await handle(v, post(token, {}))
    }
    const busy = await handle(v, post(token, {}))
    expect(busy.reply.status).toBe(429)

    const made = await request()
    const later = await handle(
      v,
      { method: "GET", query: { r: tokenOf(made.link) }, body: "" },
      Date.now() + 15 * 86_400_000,
    )
    expect(later.reply.status).toBe(410)

    const shutting = await request()
    await shut(v, shutting.link, BASE)
    const closed = await handle(v, {
      method: "GET",
      query: { r: tokenOf(shutting.link) },
      body: "",
    })
    expect(closed.reply.status).toBe(410)
  })

  test("required and optional fields: it stays open once the required ones come", async () => {
    const made = await open(
      v,
      {
        title: "One key",
        fields: [
          { label: "Key", item: "solo/key" },
          { label: "Spare key", item: "solo/spare", optional: true },
        ],
      },
      BASE,
    )
    const token = tokenOf(made.link)
    expect(made.brand).toBe("")
    const { cfg, seal: sealIt } = await pageOf(token)
    expect(cfg.brand).toEqual({ name: "", logo: "", accent: "", footer: "", site: "" })
    expect(cfg.fields.map((f) => [f.optional, f.saved])).toEqual([
      [false, 0],
      [true, 0],
    ])
    const done = await handle(v, post(token, { f1: await sealIt("f1", "dummy-solo") }))
    expect(done.received?.closed).toBe(false)
    const answered: unknown = JSON.parse(done.reply.body)
    expect(Object.keys(answered ?? {})).toEqual(["received", "saved"])
    expect(done.reply.body).toMatch(/^\{"received":\["Key"\],"saved":\{"f1":\d+\}\}$/u)
    expect(valueOf("solo/key", "credential")).toBe("dummy-solo")
    const listed = await list(v, BASE, { which: made.id })
    const [shown] = listed.requests
    expect(shown?.state).toBe("open")
    expect(shown?.link).toBe(made.link)
    expect(shown?.fields.map((f) => f.received !== false)).toEqual([true, false])
  })

  test("a request made before brands is still served at its link", async () => {
    const pair = await newKeyPair()
    const token = "L".repeat(32)
    const binding = `request:${createHash("sha256").update(token).digest("hex").slice(0, 32)}`
    await keepAsk(v, binding, {
      kind: "request",
      token,
      key: pair.key,
      secretKey: pair.secretKey,
      title: "Send the old credentials",
      from: "Example Co",
      message: "",
      site: "https://example.com",
      fields: [oldField("f1", "Old key", "old/key"), oldField("f2", "Old token", "old/token")],
      notesItem: "old/notes",
      tags: [],
      folder: "",
      spaces: [],
      created: Date.now(),
      expires: Date.now() + 86_400_000,
      closed: 0,
      why: "",
      posts: [],
    })
    const { reply, cfg, seal: sealIt } = await pageOf(token)
    expect(reply.status).toBe(200)
    expect(cfg.brand.name).toBe("Example Co")
    expect(cfg.brand.logo.startsWith("data:image/svg+xml;base64,")).toBe(true)
    expect(cfg.fields.map((f) => [f.id, f.optional])).toEqual([
      ["f1", true],
      ["f2", true],
      ["notes", true],
    ])
    const first = await handle(v, post(token, { f1: await sealIt("f1", "dummy-old-key") }))
    expect(first.received?.closed).toBe(false)
    const last = await handle(v, post(token, { f2: await sealIt("f2", "dummy-old-token") }))
    expect(last.received?.closed).toBe(false)
    expect(valueOf("old/token", "credential")).toBe("dummy-old-token")
    // It takes them again: the old link is as lasting as a new one.
    const notes = await handle(v, post(token, { notes: await sealIt("notes", "dummy-old-notes") }))
    expect(notes.received?.replaced).toEqual([])
    const again = await handle(v, post(token, { f2: await sealIt("f2", "dummy-old-token-2") }))
    expect(again.received?.replaced).toEqual(["Old token"])
    expect(valueOf("old/token", "credential")).toBe("dummy-old-token-2")
    const page = await pageOf(token)
    expect(page.cfg.fields.map((f) => f.saved > 0)).toEqual([true, true, true])
    expect(page.reply.body).not.toContain("dummy-old")
  })
})
