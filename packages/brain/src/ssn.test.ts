// Made-up numbers throughout: 219-09-9999 was an advertisement's, never a person's.
import { expect, test } from "bun:test"

import { redact, redactRecord, redactValue } from "./redact.ts"
import { blankSsns, ssnOpen } from "./ssn.ts"

const D = "219-09-9999"
const S = "219 09 9999"
const U = "219099999"

test("one written in groups is masked, label or none", () => {
  for (const n of [D, S, "219–09–9999", "219\u00A009\u00A09999"]) {
    expect(redact(`JANE DOE      ${n}\nPage 2`)).toBe("JANE DOE      [SSN]\nPage 2")
  }
  expect(redact(JSON.stringify({ out: `a\n${D}\tb` }))).toBe(`{"out":"a\\n[SSN]\\tb"}`)
})

test("one with no separators is masked by its name", () => {
  for (const line of [
    `SSN: ${U}`,
    `ssn=${U}`,
    `Social Security number ${U}`,
    `SOCIAL SECURITY NO. ${U}`,
    `SSN or EIN: ${U}`,
    `SSN for Jane Doe: ${U}`,
    `"payeeSsn": "${U}"`,
    `{\\"ssn\\":\\"${U}\\"}`,
    `"TINType": "SSN",\n  "TIN": "${U}"`,
    `<td>SSN</td><td>${U}</td>`,
    `<input value="${U}" name="ssn">`,
    `<input name="ssn" type="text" value="${U}">`,
    `textbox "Social Security number" [ref=e12]: ${U}`,
    `AXTextField "Social Security number" desc="SSN" value="${U}"`,
    `SSN 219.09.9999`,
  ]) {
    expect(redact(line)).not.toMatch(/9999/u)
    expect(redact(line)).toContain("[SSN]")
  }
})

test("a record's key or label names its value", () => {
  expect(redactRecord({ ssn: U, zip: "94107" })).toEqual({ ssn: "[SSN]", zip: "94107" })
  expect(redactValue({ a: [{ taxSsn: 219_099_999 }] })).toEqual({ a: [{ taxSsn: "[SSN]" }] })
  expect(redactValue({ label: "Social Security number", value: U })).toEqual({
    label: "Social Security number",
    value: "[SSN]",
  })
  const order = { order: U, note: "SSN missing" }
  expect(redactValue(order)).toBe(order)
})

test("ordinary numbers stay", () => {
  for (const line of [
    `Order ${U} shipped`,
    `Order #${D}`,
    `{"id":${U},"status":"paid"}`,
    `{"ssn":null,"id":"${U}"}`,
    `{"ssn":"","order":"${U}"}`,
    `SSN missing for order ${U}`,
    "Call 415-555-0134 or (415) 555-0134, +82 219-09-9999",
    "phone 415 555 0134",
    "2026-12-25 09:12:44",
    "94107-1234",
    "1Z999AA10123456784",
    "9400 1000 0000 0000 0000 00",
    "123e4567-e89b-12d3-a456-426614174000",
    "part 12-219-09-9999-A",
    "000-12-3456 666-12-3456 900-12-3456 123-00-4567 123-45-0000",
    "4 219 09 9999 12",
    "EIN 12-3456789",
    "SSN: XXX-XX-XXXX, ssn: 000000000",
    "business sessions 219099999",
  ]) {
    expect(redact(line)).toBe(line)
  }
})

test("streamed text holds back one it may be partway through", () => {
  for (const [said, from] of [
    ["it is 219 ", 6],
    ["it is 219 09 ", 6],
    ["it is 219 09 9999", 6],
    ["the SSN: ", 4],
    ["the SSN: 2190", 4],
  ] as const) {
    expect(ssnOpen(said)).toBe(from)
  }
  expect(ssnOpen("the SSN is on file. ")).toBe(20)
  expect(ssnOpen("room 12 ")).toBe(8)
})

test("blanking keeps the length, and JSON as JSON", () => {
  const line = JSON.stringify({ a: `x\n${D}`, input: { ssn: 219_099_999, note: `SSN ${U}` } })
  const out = blankSsns(line)
  expect(out.length).toBe(line.length)
  expect(JSON.parse(out)).toEqual({
    a: "x\nXXX-XX-XXXX",
    input: { ssn: 999_999_999, note: "SSN XXXXXXXXX" },
  })
  expect(blankSsns(out)).toBe(out)
})

test("a long text with many names is read quickly", () => {
  const text = `SSN ${"value ".repeat(50)}`.repeat(4000)
  const t0 = performance.now()
  redact(text)
  expect(performance.now() - t0).toBeLessThan(3000)
})
