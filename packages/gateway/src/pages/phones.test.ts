// A phone number in a message is a link on every surface (Dec 17: one on the Mac went nowhere):
// a page finds the same numbers the apps do, from the cases they all read.
import { expect, test } from "bun:test"
import cases from "../../../../scripts/autolink-cases.json"
import { markdownHtml } from "./render.ts"

const calls = (html: string) =>
  [...html.matchAll(/<a href="(?<url>tel:[^"]*)"[^>]*>(?<words>[^<]*)<\/a>/gu)].map((m) => [
    m.groups?.words,
    m.groups?.url,
  ])

test("a page's phone numbers are links as in the apps, and nothing else is", () => {
  for (const c of cases.links) {
    const want = c.out.filter(([, url]) => url?.startsWith("tel:") === true)
    expect({ in: c.in, calls: calls(markdownHtml(c.in, () => null)) }).toEqual({
      in: c.in,
      calls: want,
    })
  }
})
