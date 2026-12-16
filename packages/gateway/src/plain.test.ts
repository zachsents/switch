// A push went to the lock screen as raw Markdown, its link's whole Gmail URL shown (Dec 15): every
// notification's words are plain text, links by their name, URLs never, clipped after.
import { expect, test } from "bun:test"
import { notificationText, plainText } from "./plain.ts"

const markup = /[[\]`*#]|\]\(|https?:|www\./u

test("a reply that's a link reads as the link's words", () => {
  const said =
    "[sent sam a quick heads up](https://mail.google.com/mail/?authuser=someone%40example.com#all/1a27caa5331672ec) from me@example.com"
  expect(notificationText(said)).toBe("sent sam a quick heads up from me@example.com")
})

test("marks go, words stay", () => {
  expect(plainText("**done**: the `deploy` is _live_ and ~~broken~~ fixed")).toBe(
    "done: the deploy is live and broken fixed",
  )
  expect(plainText("## Results\n- one\n- two\n1. three")).toBe("Results. one. two. three")
  expect(plainText("> quoted words")).toBe("quoted words")
  expect(plainText("see https://example.com/a?b=c, then <https://x.dev>.")).toBe("see, then.")
  expect(plainText("[https://example.com](https://example.com) is up")).toBe("is up")
  expect(plainText("a [page](https://en.wikipedia.org/wiki/Foo_(bar)) here")).toBe("a page here")
  expect(plainText("![a chart](/tmp/chart.png)")).toBe("a chart")
  expect(plainText("before\n```\ncode here\n```\nafter")).toBe("before. after")
  expect(plainText("snake_case_name and 2*3*4")).toBe("snake_case_name and 2*3*4")
  expect(plainText("[the PR][1]\n\n[1]: https://github.com/a/b/pull/1")).toBe("the PR")
})

test("a link at the cut is whole or gone, never cut inside", () => {
  const said = `${"word ".repeat(45)}and [the long link name](https://example.com/${"x".repeat(200)}) after`
  const told = notificationText(said, 240)
  expect(told.length).toBeLessThanOrEqual(240)
  expect(told).not.toMatch(markup)
  expect(told).toBe(`${"word ".repeat(45)}and the long…`)
})

test("the first sentence or two, cut on a sentence", () => {
  const said =
    "**Landed.** The fix is [live](https://github.com/a/b/commit/1). Next I'll check the push. Then clean up."
  expect(notificationText(said)).toBe("Landed. The fix is live.")
  expect(notificationText("One. Two.", 6)).toBe("One.")
  expect(notificationText("")).toBe("")
  expect(notificationText("[](https://only.a.url)")).toBe("")
})

test("plain text is unchanged, so telling twice is the same", () => {
  const once = notificationText("**sent** [it](https://a.b/c) to `x`. ok")
  expect(notificationText(once)).toBe(once)
})
