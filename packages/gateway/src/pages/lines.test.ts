// Dec 21: a message quoting a draft, a title over four lines of typed bullets, ran together as one
// paragraph: Markdown joins lines, and • is no list of its. Chat's and a card's words show their
// lines on every surface, from the cases they all read; a document's still join.
import { expect, test } from "bun:test"
import cases from "../../../../scripts/line-cases.json"
import { markdownHtml as documentHtml } from "./render.ts"
import { markdownHtml } from "./surface-html.ts"

/** What shows, a line each: `> ` in a quote, a list's items by their bullets, "` " in code. */
const outline = (html: string) => {
  const lines: string[] = []
  const lists: { next: number | null }[] = []
  let quotes = 0
  let marker: string | null = null
  let line = ""
  const lead = (mark: string) =>
    `${"> ".repeat(quotes)}${"  ".repeat(Math.max(lists.length - 1, 0))}${mark}`
  const flush = () => {
    if (line.trim() !== "") {
      lines.push(`${lead(marker ?? (lists.length > 0 ? "  " : ""))}${line.trim()}`)
      marker = null
    }
    line = ""
  }
  for (const t of html.match(/<pre\b[\s\S]*?<\/pre>|<[^>]*>|[^<]+/gu) ?? []) {
    const tag = /^<(?<name>\/?[a-z0-9]+)/u.exec(t)?.groups?.name
    if (tag === "pre") {
      flush()
      const code = t.replaceAll(/<[^>]*>/gu, "").replace(/\n$/u, "")
      lines.push(code.replaceAll(/^/gmu, `${"> ".repeat(quotes)}\` `))
    } else if (tag === undefined) {
      line += t.replaceAll(/\s+/gu, " ")
    } else if (/^\/?(?:p|br|li|ul|ol|blockquote)$/u.test(tag)) {
      flush()
      const list = lists.at(-1)
      if (tag === "ul" || tag === "ol") {
        lists.push({ next: tag === "ol" ? 1 : null })
      } else if (tag === "/ul" || tag === "/ol") {
        lists.pop()
      } else if (tag === "li" && list !== undefined) {
        marker = list.next === null ? "• " : `${String(list.next)}. `
        list.next = list.next === null ? null : list.next + 1
      } else if (tag === "blockquote") {
        quotes += 1
      } else if (tag === "/blockquote") {
        quotes -= 1
      }
    }
  }
  flush()
  return lines.join("\n").split("\n")
}

const card = (text: string) => markdownHtml(text, () => null)

test("a card's lines show as they were written, as in the apps", () => {
  for (const c of cases) {
    expect({ in: c.in, out: outline(card(c.in)) }).toEqual({ in: c.in, out: c.out })
  }
})

test("Markdown's own blocks have no breaks of their own", () => {
  const html = card("# Head\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n1. one\n2. two\n\n---\n\nwords")
  expect(html).not.toContain("<br")
  expect(outline(card("a ![x\ny](z) b"))).toEqual(["a b"])
  expect(card("**one\ntwo**")).toBe("<p><strong>one<br>\ntwo</strong></p>\n")
  expect(outline(card("one\n\n$$\nx\n$$\n\ntwo\nthree")).slice(-2)).toEqual(["two", "three"])
})

test("a document's hard-wrapped lines still join", () => {
  expect(documentHtml("one\ntwo", () => null)).toBe("<p>one\ntwo</p>\n")
})
