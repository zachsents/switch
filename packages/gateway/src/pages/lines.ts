// Lines as they were written, for words that are chat's or a card's (a surface's Text; a document's
// markdown is often hard-wrapped, so it keeps Markdown's own reading): a line break is a line break,
// and lines that start with a typed bullet (•) are a list. `scripts/line-cases.json` holds every
// surface to the same answers; the desktop's is apps/desktop/src/lines.rs, the iPhone's Blocks.swift.

/** A line that starts with a typed bullet: its indent and its words. */
const TYPED = /^(?<indent>[ \t]*)[•◦‣⁃∙▪▫·]\s+(?<words>\S.*)$/u
/** Words that are no item's: another bullet, or a rule. */
const NO_ITEM = /^(?:[•◦‣⁃∙▪▫·]|[-*_ \t]+$)/u
/** A Markdown list's own item, up to its words. */
const ITEM = /^(?<indent>[ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+(?=\S)/u
const QUOTE = /^(?: {0,3}>[ \t]?)+/u
const FENCE = /^ *(?<mark>`{3,}(?=[^`]*$)|~{3,})/u

interface Item {
  /** Where its bullet was written, and where its words go. */
  readonly at: number
  readonly words: number
  readonly typed: boolean
}

const width = (indent: string) => indent.replaceAll("\t", "    ").length

/** What the lines so far leave open. */
interface Open {
  readonly out: string[]
  items: Item[]
  /** How many quotes deep. */
  depth: number
  /** The line before was blank, or this starts the words or a quote. */
  blank: boolean
  /** In code by its indent. */
  coded: boolean
  fence: { mark: string; depth: number } | null
}

const put = (o: Open, quote: string, words: string) => {
  o.out.push(`${quote}${" ".repeat(o.items.at(-1)?.words ?? 0)}${words}`)
}

/** Whether the line is in a fence, or shuts it. */
const inFence = (o: Open, rest: string, depth: number) => {
  if (o.fence === null) {
    return false
  }
  const inside = depth >= o.fence.depth
  const line = rest.trim()
  if (!inside || (line.startsWith(o.fence.mark) && /^(?<c>[`~])\k<c>*$/u.test(line))) {
    o.fence = null
  }
  return inside
}

/** A quote starts or ends: its last bullet doesn't take in the line after it. */
const requote = (o: Open, quote: string, depth: number) => {
  if (depth === o.depth) {
    return
  }
  if (depth < o.depth && !o.blank && o.items.some((i) => i.typed)) {
    o.out.push(quote.trimEnd())
  }
  o.items = []
  o.blank = true
  o.coded = false
  o.depth = depth
}

/** Whether the line is code, by its indent or as a fence's first. */
const isCode = (o: Open, rest: string, indent: number) => {
  o.coded = indent >= 4 && o.items.length === 0 && (o.coded || o.blank)
  const mark = indent < 4 ? FENCE.exec(rest)?.groups?.mark : undefined
  if (mark !== undefined) {
    o.fence = { mark, depth: o.depth }
    o.items = o.items.filter((i) => i.words <= indent)
  }
  return o.coded || mark !== undefined
}

/** Puts an item's line, nested as it was indented; false when it's no item's. */
const putItem = (o: Open, line: string, quote: string, rest: string, indent: number) => {
  const found = TYPED.exec(rest)?.groups?.words
  const words = found === undefined || NO_ITEM.test(found) ? undefined : found
  const own = ITEM.exec(rest)?.[0]
  if (words === undefined && own === undefined) {
    return false
  }
  o.items = o.items.filter((i) => i.at <= indent - 2)
  const under = o.items.at(-1)?.words ?? 0
  if (words !== undefined) {
    put(o, quote, `- ${words}`)
    o.items.push({ at: indent, words: under + 2, typed: true })
  } else if (own !== undefined && o.items.some((i) => i.typed)) {
    put(o, quote, rest.trimStart())
    o.items.push({ at: indent, words: under + own.trimStart().length, typed: false })
  } else {
    o.out.push(line)
    o.items.push({ at: indent, words: width(own ?? ""), typed: false })
  }
  return true
}

/** Puts a line of words: under a typed bullet its own words' next line, else the list is over. */
const putWords = (o: Open, line: string, quote: string, rest: string, indent: number) => {
  const first = o.items.find((i) => i.typed)
  if (first === undefined) {
    if (o.blank) {
      o.items = o.items.filter((i) => i.words <= indent)
    }
    o.out.push(line)
    return
  }
  if (indent <= first.at) {
    o.items = o.items.filter((i) => i.words <= indent && i.at < first.at)
    if (!o.blank) {
      o.out.push(quote.trimEnd())
    }
  }
  put(o, quote, rest.trimStart())
}

/**
 * Markdown with its typed bullets made its own (`- `), nested as they were indented; what follows
 * one and isn't indented under it starts after the list, as it reads. Code is left as it is, and
 * so are words with no typed bullet in them.
 */
export const typedLists = (text: string) => {
  const lines = text.split(/\r?\n/u)
  if (!lines.some((line) => TYPED.test(line.replace(QUOTE, "")))) {
    return text
  }
  const o: Open = { out: [], items: [], depth: 0, blank: true, coded: false, fence: null }
  for (const line of lines) {
    const quote = QUOTE.exec(line)?.[0] ?? ""
    const rest = line.slice(quote.length)
    const depth = quote.replaceAll(/[^>]/gu, "").length
    if (inFence(o, rest, depth)) {
      o.out.push(line)
    } else if (rest.trim() === "") {
      o.blank = true
      o.out.push(line)
    } else {
      requote(o, quote, depth)
      const indent = width(/^[ \t]*/u.exec(rest)?.[0] ?? "")
      if (isCode(o, rest, indent)) {
        o.out.push(line)
      } else if (!putItem(o, line, quote, rest, indent)) {
        putWords(o, line, quote, rest, indent)
      }
      o.blank = false
    }
  }
  return o.out.join("\n")
}

const TOKENS = /<pre\b[\s\S]*?<\/pre>|<[^>]*>|\n|[^<\n]+/gu
const BLOCK =
  /^<(?:pre\b[\s\S]*|\/?(?:p|ul|ol|li|blockquote|h[1-6]|hr|br|table|thead|tbody|tr|th|td)\b[^>]*)>$/u

/** Markdown's HTML with each line break in its words shown. */
export const shownBreaks = (html: string) => {
  const tokens = html.match(TOKENS) ?? []
  return tokens
    .map((t, i) => {
      const before = tokens[i - 1]
      const after = tokens[i + 1]
      const inWords =
        t === "\n" &&
        before !== undefined &&
        after !== undefined &&
        !BLOCK.test(before) &&
        !BLOCK.test(after)
      return inWords ? "<br>\n" : t
    })
    .join("")
}
