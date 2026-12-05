// A texted sign-in code read from a Messages database: a stand-in chat.db in a temporary folder.
import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { brandOf, codeIn, decodeBody, textedCode } from "./codes.ts"

const dir = mkdtempSync(path.join(tmpdir(), "switch-codes-test-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** An attributedBody as Messages writes one: the words after NSString's `+` and their length. */
const body = (text: string) => {
  const words = Buffer.from(text, "utf-8")
  const size =
    words.length < 0x80
      ? Buffer.from([words.length])
      : Buffer.concat([
          Buffer.from([0x81]),
          Buffer.from([words.length % 256, Math.floor(words.length / 256)]),
        ])
  return Buffer.concat([
    Buffer.from(
      "040b73747265616d747970656481e803840140848484124e534174747269627574656453747269" +
        "6e67008484084e534f626a656374008592848484084e53537472696e67019484012b",
      "hex",
    ),
    size,
    words,
    Buffer.from("8684026949", "hex"),
  ])
}

const appleNs = (ms: number) => (ms - 978_307_200_000) * 1e6

const chatDb = (
  rows: { guid: string; at: number; text: string | null; body?: Buffer; mine?: number }[],
) => {
  const file = path.join(dir, `chat-${Math.random().toString(36).slice(2)}.db`)
  const db = new Database(file)
  db.run(
    "CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, date INTEGER, text TEXT, attributedBody BLOB, is_from_me INTEGER)",
  )
  for (const r of rows) {
    db.query(
      "INSERT INTO message (guid, date, text, attributedBody, is_from_me) VALUES (?, ?, ?, ?, ?)",
    ).run(r.guid, appleNs(r.at), r.text, r.body ?? null, r.mine ?? 0)
  }
  db.close()
  return file
}

test("a site's name from its host", () => {
  expect(brandOf("accounts.hetzner.com")).toBe("hetzner")
  expect(brandOf("www.example.co.uk")).toBe("example")
  expect(brandOf("login.foo.io")).toBe("foo")
})

test("one code near its label, never any number", () => {
  expect(
    codeIn(
      "Your client number: K0636938725\n\nTo ensure that only you have access to your account, please enter the following verification code:\n\n368031\n\nIf you did not try to log in",
    ),
  ).toBe("368031")
  expect(codeIn("Your Hetzner code is 551203. Don't share it.")).toBe("551203")
  expect(codeIn("123456 is your Example sign-in code")).toBe("123456")
  expect(codeIn("Order 88231 ships tomorrow")).toBeNull()
  expect(codeIn("verification code 111111 or verification code 222222")).toBeNull()
})

test("the words of an attributedBody", () => {
  expect(decodeBody(body("Hetzner: your code is 402211"))).toBe("Hetzner: your code is 402211")
  const long = `Hetzner ${"x".repeat(200)} code 908172`
  expect(decodeBody(body(long))).toBe(long)
})

test("the newest code from the site since then, its body decoded, each used once", () => {
  const now = Date.now()
  const db = chatDb([
    { guid: "old", at: now - 20 * 60_000, text: "Your Hetzner verification code is 111111" },
    { guid: "other", at: now - 30_000, text: "Your Acme verification code is 222222" },
    { guid: "mine", at: now - 20_000, text: "Hetzner verification code 333333", mine: 1 },
    {
      guid: "new",
      at: now - 10_000,
      text: null,
      body: body("Your Hetzner verification code is 444444"),
    },
  ])
  const since = now - 5 * 60_000
  expect(textedCode("accounts.hetzner.com", since, db)).toEqual({ found: true, code: "444444" })
  expect(textedCode("accounts.hetzner.com", since, db)).toEqual({ found: false })
  expect(textedCode("acme.com", since, db)).toEqual({ found: true, code: "222222" })
  expect(textedCode("hetzner.com", since, path.join(dir, "none.db"))).toEqual({ found: false })
  expect(() => textedCode("hetzner.com", now - 60 * 60_000, db)).toThrow("expired")
})
