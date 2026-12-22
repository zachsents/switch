// A known security code, too short to know alone, is known near its name: on its line either side
// of it, or as a value alone in a record that names a code. Unknown numbers, and known ones far
// from any such name, stay.
import { createHash } from "node:crypto"
import { expect, test } from "bun:test"

import { knowSecrets, redact, redactRecord, redactValue } from "./redact.ts"

const salt = Buffer.from("test-salt-0123456")
const h = (text: string) =>
  createHash("sha256").update(salt).update(text, "utf-8").digest("hex").slice(0, 32)

knowSecrets("test-vault", {
  salt: salt.toString("base64"),
  base: 31,
  entries: [],
  digits: [
    { n: 3, h: h("731"), label: "Test card security code" },
    { n: 4, h: h("4826"), label: "Bank pin" },
  ],
})

const MASK = "[Test card security code]"

test("an accessibility line that names the field apart from its value hides the code", () => {
  const line = `AXTextField "Security code" desc="Security code" value="731"`
  expect(redact(line)).toBe(`AXTextField "Security code" desc="Security code" value="${MASK}"`)
  // As a tool result's JSON carries it, escaped.
  const json = JSON.stringify({ found: [line] })
  expect(redact(json)).not.toContain("731")
})

test("a page's field with its value before its name hides the code", () => {
  expect(redact(`<input value="731" name="cvc" autocomplete="cc-csc">`)).not.toContain("731")
  expect(redact("CVV: 731")).toBe(`CVV: ${MASK}`)
  expect(redact("PIN 4826, then enter")).toBe("PIN [Bank pin], then enter")
})

test("a number that isn't the code, or the code with no code's name on its line, stays", () => {
  expect(redact(`AXTextField "Security code" value="732"`)).toContain("732")
  expect(redact("Order 731 shipped\nSecurity code field is empty")).toContain("Order 731")
  expect(redact("Total $731 for 3 items")).toContain("731")
  expect(redact("spinning 731 times")).toContain("731")
})

test("a record that names a code hides its value alone", () => {
  const field = { label: "Security code", role: "AXTextField", value: "731" }
  expect(redactValue(field)).toEqual({ ...field, value: MASK })
  expect(redactRecord({ cvc: "731", zip: "94107" })).toEqual({ cvc: MASK, zip: "94107" })
  const found: string[] = []
  redactValue({ fields: [{ name: "pin", value: "4826" }] }, found)
  expect(found).toEqual(["Bank pin"])
  // No code's name: a bare known number alone stays (it's any number's).
  expect(redactValue({ label: "Quantity", value: "731" })).toEqual({
    label: "Quantity",
    value: "731",
  })
})

/** A made-up key. */
const made = (i: number) => Bun.hash(`a${i}`).toString(36) + Bun.hash(`b${i}`).toString(36)

const took = (text: string) => {
  const at = performance.now()
  const out = redact(text)
  return { out, ms: performance.now() - at }
}

test("a long line costs what the same words on many lines do", () => {
  const words = Array.from({ length: 10_000 }, (_, i) => `api_key: ${made(i)}`)
  const lines = took(words.join("\n"))
  const line = took(words.join(" | "))
  expect(line.out.split(" | ")).toEqual(lines.out.split("\n"))
  expect(line.ms).toBeLessThan(lines.ms * 3)
})

const KEY = made(1)
/** An error's key: 16 hex digits, varied enough to look like a secret. */
const ID = createHash("sha256").update("18").digest("hex").slice(0, 16)

test("an import excuses its own words, not the rest of its line", () => {
  const imported = "import { apiKey, makeV4Token8Q2xZ7 } from './keys'"
  expect(redact(imported)).toBe(imported)
  for (const line of [
    `${imported}; const api_key = "${KEY}"`,
    `const api_key = "${KEY}"; ${imported}`,
    `import { a } from "./a"; api_key="${KEY}"; import { b } from "./b"; auth_token="${KEY}x"`,
    // Named by the import's last word, but outside it.
    `["import { a } from './token'","${KEY}"]`,
    // Cut before its closing quote: what follows isn't its module's name.
    `import { a } from './a api_key=${KEY} and 'b'`,
    `import { a } from './a api_key='${KEY}'`,
  ]) {
    expect(redact(line)).not.toContain(KEY)
    expect(redact(line)).toContain("[generic-api-key]")
  }
  // A tool's result, as one line of JSON.
  const result = JSON.stringify({ rows: [{ code: imported }, { text: `api_key: ${KEY}` }] })
  expect(redact(result)).toBe(result.replace(KEY, "[generic-api-key]"))
})

test("a build's secret mount excuses its own words, not the rest of its line", () => {
  const mount = "RUN --mount=type=secret,id=npm7Zt2Lm9Xw4 cat"
  expect(redact(mount)).toBe(mount)
  expect(redact(`${mount} && api_key=${KEY}`)).toBe(`${mount} && api_key=[generic-api-key]`)
})

test("an error's record, as its report names it, stays", () => {
  const record = `Its record: errors where key == ${ID}.`
  expect(redact(record)).toBe(record)
  expect(redact(JSON.stringify({ text: `Failed\n${record}` }))).toContain(ID)
  // Only there, and only a record's key.
  expect(redact(`api_key == ${ID}`)).toBe("api_key == [generic-api-key]")
  expect(redact(`errors where key == ${KEY}`)).not.toContain(KEY)
  expect(redact(`${record} api_key=${KEY}`)).not.toContain(KEY)
})

test("a long line of imports and keys costs what the same words on many lines do", () => {
  const words = Array.from(
    { length: 10_000 },
    (_, i) => `import { a${i} } from './a' ; api_key: ${made(i)}`,
  )
  const lines = took(words.join("\n"))
  const line = took(words.join(" | "))
  expect(line.out.split(" | ")).toEqual(lines.out.split("\n"))
  expect(line.ms).toBeLessThan(lines.ms * 3)
})
