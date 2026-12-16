/**
 * Words for a notification (an iPhone push, a Mac's notification, a Live Activity's line): plain
 * text, never Markdown. A link reads as its name, a URL is never shown, and the marks (bold, code,
 * headings, list markers, quotes) go. Every surface's words come through here, plain first and
 * clipped after, so a cut never lands inside a link.
 */

/** A link's target: anything up to its closing parenthesis, one level of parentheses inside. */
const TARGET = String.raw`\((?:[^()\s]|\([^()]*\))*(?:\s+"[^"]*")?\)`

/** Markdown as plain text: what it reads as, on one line. */
export const plainText = (markdown: string): string =>
  markdown
    // Code blocks and HTML comments say nothing a notification can show.
    .replaceAll(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/gu, "\n")
    .replaceAll(/<!--[\s\S]*?-->/gu, "")
    // Images and links read as their words; a reference link too.
    .replaceAll(new RegExp(String.raw`!\[(?<w>[^\]]*)\]${TARGET}`, "gu"), "$<w>")
    .replaceAll(new RegExp(String.raw`\[(?<w>[^\]]*)\]${TARGET}`, "gu"), "$<w>")
    .replaceAll(/\[(?<w>[^\]]+)\]\[[^\]]*\]/gu, "$<w>")
    .replaceAll(/^\s*\[[^\]]+\]:\s+\S+.*$/gmu, "")
    // A URL, bare or in angle brackets, is never shown.
    .replaceAll(/<(?:[a-z][a-z0-9+.-]*:|www\.)[^>\s]*>/giu, "")
    .replaceAll(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?'")\]]/giu, "")
    .replaceAll(/<\/?[a-z][^>]*>/giu, " ")
    // Line marks: headings, quotes, list markers, rules, table bars.
    .replaceAll(/^[ \t]*#{1,6}[ \t]+(?<w>.*?)[ \t#]*$/gmu, "$<w>")
    .replaceAll(/^[ \t]*(?:>[ \t]?)+/gmu, "")
    .replaceAll(/^[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gmu, "")
    .replaceAll(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, "")
    .replaceAll(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*$/gmu, "")
    .replaceAll(/[ \t]*\|[ \t]*/gu, " ")
    // Inline marks: code, bold, italics, strikes.
    .replaceAll(/(?<m>`+)(?<w>[\s\S]*?)\k<m>/gu, "$<w>")
    .replaceAll(/(?<m>\*\*|__)(?=\S)(?<w>[\s\S]*?\S)\k<m>/gu, "$<w>")
    .replaceAll(/~~(?=\S)(?<w>[\s\S]*?\S)~~/gu, "$<w>")
    .replaceAll(/(?<![\w*])\*(?=\S)(?<w>[^*\n]*?\S)\*(?![\w*])/gu, "$<w>")
    .replaceAll(/(?<![\p{L}\p{N}_])_(?=\S)(?<w>[^_\n]*?\S)_(?![\p{L}\p{N}_])/gu, "$<w>")
    .replaceAll(/\\(?<w>[\\`*_{}[\]()#+\-.!|>~])/gu, "$<w>")
    // What a dropped URL left: empty brackets, a space before punctuation.
    .replaceAll(/\(\s*\)|\[\s*\]/gu, "")
    // Each line one sentence: one that doesn't end on its own is ended, so lines don't run together.
    .split(/\n/u)
    .map((line) => line.replaceAll(/\s+/gu, " ").trim())
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line, i, all) => (i < all.length - 1 && !/[.!?…:;,]$/u.test(line) ? `${line}.` : line))
    .join(" ")
    .replaceAll(/\s+(?<w>[.,;:!?…])/gu, "$<w>")
    .replaceAll(/\s{2,}/gu, " ")
    .trim()

/** Text cut to `most` characters at a word, with an ellipsis when it was cut. */
export const clipWords = (text: string, most: number) => {
  if (text.length <= most) {
    return text
  }
  const head = text.slice(0, most - 1)
  const space = head.lastIndexOf(" ")
  const words = space > most / 2 ? head.slice(0, space) : head
  return `${words.replace(/[\s.,;:!?…-]+$/u, "")}…`
}

/**
 * Words for a notification: `markdown` as plain text, then its first sentence or two, within
 * `most` characters (240 by default). A first sentence longer than that is cut at a word.
 */
export const notificationText = (markdown: string, most = 240): string => {
  const plain = plainText(markdown)
  if (plain === "") {
    return ""
  }
  const sentences = plain.split(/(?<=[.!?…])\s+(?=\S)/u)
  let kept = ""
  for (const sentence of sentences.slice(0, 2)) {
    const next = kept === "" ? sentence : `${kept} ${sentence}`
    if (next.length > most) {
      break
    }
    kept = next
  }
  return kept === "" ? clipWords(plain, most) : kept
}
