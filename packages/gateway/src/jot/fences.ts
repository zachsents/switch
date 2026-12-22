// A widget's fenced blocks as text: the one an element owns, by its line, read or replaced in place, as
// Jot's live mode mends a widget (github.com/zachsents/jot, src/live/session.ts and server/repair.ts).

interface Fence {
  /** Which of the source's fenced blocks it is, from 0. */
  readonly nth: number
  readonly start: number
  /** Its last line: the closing ```, or the source's end when it isn't closed. */
  readonly end: number
  readonly indent: string
  readonly lang: string
  readonly code: string
}

const fencesOf = (source: string): readonly Fence[] => {
  const lines = source.split("\n")
  const out: Fence[] = []
  let at = 0
  while (at < lines.length) {
    const opening = lines[at] ?? ""
    if (opening.trimStart().startsWith("```")) {
      const start = at
      const indent = opening.slice(0, opening.length - opening.trimStart().length)
      const close = lines.findIndex((l, i) => i > start && l.trim() === "```")
      const end = close === -1 ? lines.length : close
      out.push({
        nth: out.length,
        start,
        end,
        indent,
        lang: opening.trim().slice(3).trim(),
        code: lines
          .slice(start + 1, end)
          .map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l.trimStart()))
          .join("\n"),
      })
      at = end
    }
    at += 1
  }
  return out
}

/** The block of the element on `line` (from 1): it opens on that line (a bare one) or right under it. */
export const fenceAt = (source: string, line: number): Fence | null =>
  fencesOf(source).find((f) => f.start >= line - 1 && f.start <= line + 1) ?? null

/** The code of an answer: as it is, or out of the fence it came in, with the fence's language. */
const unfenced = (code: string) => {
  const m = /^\s*```(?<lang>[a-z-]*)\n(?<code>[\s\S]*?)\n?\s*```\s*$/u.exec(code)
  return m?.groups
    ? { code: m.groups.code ?? "", lang: m.groups.lang ?? "" }
    : { code: code.replace(/\n+$/u, ""), lang: "" }
}

/** The source with its `nth` block's code replaced, its indentation kept; null when it has no such block. */
export const mended = (source: string, nth: number, code: string): string | null => {
  const fence = fencesOf(source)[nth]
  if (fence === undefined) {
    return null
  }
  const given = unfenced(code)
  const lines = source.split("\n")
  return [
    ...lines.slice(0, fence.start),
    `${fence.indent}\`\`\`${given.lang || fence.lang}`,
    ...given.code.split("\n").map((l) => (l === "" ? l : `${fence.indent}${l}`)),
    `${fence.indent}\`\`\``,
    ...lines.slice(fence.end + 1),
  ].join("\n")
}

/** A block's code with its lines numbered, as an error names them. */
export const numbered = (code: string) =>
  code
    .split("\n")
    .map((l, i) => `${String(i + 1).padStart(3)}| ${l}`)
    .join("\n")
