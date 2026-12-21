// A secret request end to end, against a vault in a folder of its own: the page's own sealing code
// (run here as the browser runs it) seals each value, the post opens into the items it names, and no
// value shows up anywhere but those items: not in the reply, the event, the audit, a log line or
// the vault's file.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { keysOf, newKeyPair, newVaultKey } from "./crypto.ts"
import { baseOf, handle, list, open, resetMisses, SEAL_JS, shut } from "./requests.ts"
import type { Post } from "./requests.ts"
import { audit, openDb, seedGrants } from "./store.ts"
import type { Vault } from "./store.ts"

const BASE = "https://hooks.example.ts.net/in/secrets/0123456789abcdef"
const PROD_KEY = "dummy-prod-key-alpha"
const DEV_KEY = "dummy-dev-key-bravo"
const TOKEN = "dummy-bearer-token-charlie"
const NOTE = "dummy note: the dev box is back Feb 2"
const VALUES = [PROD_KEY, DEV_KEY, TOKEN, NOTE]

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
      from: "Example Co",
      fields: [
        { label: "Production API key", item: "acme/api-key-prod", hint: "Header X-Api-Key" },
        { label: "Development API key", item: "acme/api-key-dev" },
        { label: "Production token", item: "acme/token-prod" },
      ],
      notes_item: "acme/request-notes",
      tags: ["acme"],
      spaces: ["acme-space"],
    },
    BASE,
    now,
  )

const tokenOf = (link: string) => new URL(link).searchParams.get("r") ?? ""

/** The page, and its seal(), run as the browser runs it. */
const pageOf = async (token: string) => {
  const got = await handle(v, { method: "GET", query: { r: token }, body: "" })
  const cfgText = /<script type="application\/json" id="cfg">(?<cfg>.*?)<\/script>/u.exec(
    got.reply.body,
  )?.groups?.cfg
  const cfg: unknown = JSON.parse(cfgText ?? "null")
  // oxlint-disable-next-line no-new-func, typescript/no-implied-eval, typescript/no-unsafe-type-assertion -- the page's own code, as a browser runs it
  const make = new Function("cfg", `${SEAL_JS}\nreturn seal`) as (
    c: unknown,
  ) => (field: string, text: string) => Promise<{ enc: string; ct: string }>
  return { reply: got.reply, seal: make(cfg) }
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

describe("a secret request", () => {
  test("its page is locked down and seals in the browser", async () => {
    const made = await request()
    expect(made.link.startsWith(`${BASE}?r=`)).toBe(true)
    const { reply } = await pageOf(tokenOf(made.link))
    expect(reply.status).toBe(200)
    expect(reply.headers["Content-Security-Policy"]).toContain("default-src 'none'")
    expect(reply.headers["Content-Security-Policy"]).toContain("connect-src 'self'")
    expect(reply.headers["Referrer-Policy"]).toBe("no-referrer")
    expect(reply.headers["Cache-Control"]).toBe("no-store")
    expect(reply.body).toContain("Production API key")
    expect(reply.body).toContain("Secure send")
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
    const { seal } = await pageOf(token)
    const sent = post(token, {
      f1: await seal("f1", PROD_KEY),
      f3: await seal("f3", ` ${TOKEN}\n`),
      notes: await seal("notes", NOTE),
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

    // A field that has its answer isn't changed by the link again.
    const again = await handle(v, post(token, { f1: await seal("f1", "dummy-replacement") }))
    expect(again.reply.status).toBe(400)
    expect(valueOf("acme/api-key-prod", "credential")).toBe(PROD_KEY)

    // The last one closes it, and its link with it.
    const last = await handle(v, post(token, { f2: await seal("f2", DEV_KEY) }))
    expect(last.received?.closed).toBe(true)
    expect(valueOf("acme/api-key-dev", "credential")).toBe(DEV_KEY)
    const gone = await handle(v, { method: "GET", query: { r: token }, body: "" })
    expect(gone.reply.status).toBe(410)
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
    for (let i = 0; i < 10; i += 1) {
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
})
