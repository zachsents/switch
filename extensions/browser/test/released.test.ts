// What the vault released is masked in what the browser says back: a long one wherever it shows, a
// short code only near a code's name or as all there is to say.
import { beforeEach, expect, test } from "bun:test"

import { forgetReleased, keepReleased, maskReleased } from "../src/released.ts"

beforeEach(() => {
  forgetReleased()
  keepReleased("731")
  keepReleased("hunter2-long-password")
})

test("a long value is masked wherever it shows", () => {
  expect(maskReleased("typed hunter2-long-password into it")).toBe("typed [secret] into it")
})

test("a short code is masked near a code's name, either side, on its line", () => {
  expect(maskReleased(`AXTextField "Security code" desc="Security code" value="731"`)).toBe(
    `AXTextField "Security code" desc="Security code" value="[secret]"`,
  )
  expect(maskReleased(`<input value="731" name="cvc">`)).toBe(`<input value="[secret]" name="cvc">`)
})

test("a short code alone, as a script reading the field says it, is masked", () => {
  expect(maskReleased("731")).toBe("[secret]")
  expect(maskReleased(' "731"\n')).toBe(' "[secret]"\n')
})

test("a short code with no code's name near it, or another number, stays", () => {
  expect(maskReleased("Total $731 today\nEnter the security code")).toBe(
    "Total $731 today\nEnter the security code",
  )
  expect(maskReleased(`"Security code" value="732"`)).toBe(`"Security code" value="732"`)
  expect(maskReleased("7310")).toBe("7310")
})
