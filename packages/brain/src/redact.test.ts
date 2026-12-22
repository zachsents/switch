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

const took = (text: string) => {
  const at = performance.now()
  const out = redact(text)
  return { out, ms: performance.now() - at }
}

test("a long line costs what the same words on many lines do", () => {
  const words = Array.from(
    { length: 10_000 },
    (_, i) => `api_key: ${Bun.hash(`a${i}`).toString(36)}${Bun.hash(`b${i}`).toString(36)}`,
  )
  const lines = took(words.join("\n"))
  const line = took(words.join(" | "))
  expect(line.out.split(" | ")).toEqual(lines.out.split("\n"))
  expect(line.ms).toBeLessThan(lines.ms * 3)
})
