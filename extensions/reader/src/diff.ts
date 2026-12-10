// What changed between two versions of a document, as rows a client draws: unchanged lines, lines
// gone, lines new, and a line changed in place with its words marked (`p`: each piece kept, cut or
// added). Markdown is compared as it reads, a line a block (headings, list items, quotes kept as
// their kind), so a link or emphasis added alone doesn't count as a change; anything else line by
// line as it is.
import { diffArrays, diffWordsWithSpace } from "diff"

/** A line's kind, drawn as it reads: a heading by level, a list item, a quote, a table row, code. */
type Style = "h1" | "h2" | "h3" | "li" | "q" | "tr" | "code"

interface Line {
  readonly t: string
  readonly s?: Style
}

/** A piece of a changed line: 0 kept, -1 cut, 1 added. */
type Piece = readonly [string, 0 | -1 | 1]

export type Row =
  | {
      readonly k: "="
      readonly t: string
      readonly s?: Style
      readonly a: number
      readonly b: number
    }
  | { readonly k: "-"; readonly t: string; readonly s?: Style; readonly a: number }
  | { readonly k: "+"; readonly t: string; readonly s?: Style; readonly b: number }
  | {
      readonly k: "~"
      readonly p: readonly Piece[]
      readonly s?: Style
      readonly a: number
      readonly b: number
      /** Few enough words changed to read as one line, cuts struck through beside what's added. */
      readonly m: boolean
    }

/** Inline Markdown as it reads: emphasis, code marks and links' addresses gone. */
const inline = (s: string) =>
  s
    .replaceAll(/!\[(?<alt>[^\]]*)\]\([^)]*\)/gu, "$<alt>")
    .replaceAll(/\[(?<text>[^\]]+)\]\([^)]*\)/gu, "$<text>")
    .replaceAll(/(?<mark>\*\*|__)(?<text>.+?)\k<mark>/gu, "$<text>")
    .replaceAll(/(?<![\w*])\*(?<text>[^*\s][^*]*?)\*(?![\w*])/gu, "$<text>")
    .replaceAll(/(?<![\w_])_(?<text>[^_\s][^_]*?)_(?![\w_])/gu, "$<text>")
    .replaceAll(/`(?<text>[^`]+)`/gu, "$<text>")
    .replaceAll(/<\/?[a-z][^>]*>/giu, "")
    .trim()

const HEADING = /^(?<marks>#{1,6})\s+(?<text>.*?)\s*#*\s*$/u
const ITEM = /^\s*(?:[-*+]|(?<n>\d+[.)]))\s+(?:\[[ xX]\]\s+)?(?<text>.*)$/u
const RULE = /^\s*(?:[-*_]\s*){3,}$/u
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/u

const headingOf = (level: number): Style => {
  if (level <= 1) {
    return "h1"
  }
  return level === 2 ? "h2" : "h3"
}

/** A Markdown document's lines as they read, blank lines and rules gone. */
const prose = (markdown: string): Line[] => {
  const out: Line[] = []
  let fenced = false
  for (const raw of markdown.split(/\r?\n/u)) {
    if (/^\s*(?:```|~~~)/u.test(raw)) {
      fenced = !fenced
      continue
    }
    if (fenced) {
      out.push({ t: raw, s: "code" })
      continue
    }
    if (raw.trim() === "" || RULE.test(raw) || TABLE_RULE.test(raw)) {
      continue
    }
    const heading = HEADING.exec(raw)?.groups
    if (heading?.marks !== undefined) {
      out.push({ t: inline(heading.text ?? ""), s: headingOf(heading.marks.length) })
      continue
    }
    const item = ITEM.exec(raw)?.groups
    if (item !== undefined) {
      const text = inline(item.text ?? "")
      out.push({ t: item.n === undefined ? text : `${item.n} ${text}`, s: "li" })
      continue
    }
    if (raw.trimStart().startsWith(">")) {
      out.push({ t: inline(raw.trimStart().replace(/^>+\s?/u, "")), s: "q" })
      continue
    }
    if (raw.trimStart().startsWith("|")) {
      const cells = raw
        .trim()
        .replace(/^\|/u, "")
        .replace(/\|$/u, "")
        .split("|")
        .map((c) => inline(c))
      out.push({ t: cells.join("   "), s: "tr" })
      continue
    }
    out.push({ t: inline(raw) })
  }
  return out
}

const keyOf = (l: Line) => `${l.s ?? ""}\u0000${l.t}`

const wordsIn = (s: string) => s.split(/\s+/u).filter((w) => w !== "").length

const opOf = (p: { readonly added: boolean; readonly removed: boolean }) => {
  if (p.added) {
    return 1
  }
  return p.removed ? -1 : 0
}

/** A changed line's pieces, short kept stretches between changes folded into them so it reads. */
const piecesOf = (before: string, after: string): Piece[] => {
  const parts = diffWordsWithSpace(before, after)
  const raw: Piece[] = parts.map((p) => [p.value, opOf(p)])
  // A space or a short word kept between two changes reads as part of them.
  const glued: Piece[] = []
  for (const [i, p] of raw.entries()) {
    const prev = raw[i - 1]
    const next = raw[i + 1]
    const between = prev !== undefined && next !== undefined && prev[1] !== 0 && next[1] !== 0
    if (p[1] === 0 && between && (p[0].trim() === "" || p[0].trim().length < 3)) {
      glued.push([p[0], -1], [p[0], 1])
    } else {
      glued.push(p)
    }
  }
  // Each run of changes as what was cut, then what was added.
  const out: Piece[] = []
  let cut = ""
  let added = ""
  const flush = () => {
    if (cut !== "") {
      out.push([cut, -1])
    }
    if (added !== "") {
      out.push([added, 1])
    }
    cut = ""
    added = ""
  }
  for (const p of glued) {
    if (p[1] === 0) {
      flush()
      const last = out.at(-1)
      if (last !== undefined && last[1] === 0) {
        out[out.length - 1] = [last[0] + p[0], 0]
      } else {
        out.push(p)
      }
    } else if (p[1] === -1) {
      cut += p[0]
    } else {
      added += p[0]
    }
  }
  flush()
  return out
}

/** How alike two lines are: the share of their words kept, 0 to 1. */
const alike = (pieces: readonly Piece[]) => {
  let kept = 0
  let all = 0
  for (const [t, op] of pieces) {
    const n = t.length
    all += n
    if (op === 0) {
      kept += n * 2
      all += n
    }
  }
  return all === 0 ? 1 : kept / all
}

/** Alike enough to be the same line changed. */
const PAIRED = 0.4
/** Alike enough to read as one line with its cuts and additions. */
const MERGED = 0.6

/**
 * Each cut line's alikeness to each added line of the same kind (its pieces when alike enough), and
 * the most alikeness pairing them in order can reach from each place (`best`).
 */
const alignment = (cuts: readonly Line[], adds: readonly Line[]) => {
  const n = cuts.length
  const m = adds.length
  const pieces = new Map<number, Piece[]>()
  const score = (i: number, j: number) => {
    const c = cuts[i]
    const d = adds[j]
    if (c === undefined || d === undefined || (c.s ?? "") !== (d.s ?? "")) {
      return 0
    }
    const p = piecesOf(c.t, d.t)
    const s = alike(p)
    if (s < PAIRED) {
      return 0
    }
    pieces.set(i * m + j, p)
    return s
  }
  const best: number[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => 0),
  )
  const at = (i: number, j: number) => best[i]?.[j] ?? 0
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = best[i]
    for (let j = m - 1; j >= 0; j -= 1) {
      const s = score(i, j)
      const take = s > 0 ? s + at(i + 1, j + 1) : 0
      if (row !== undefined) {
        row[j] = Math.max(take, at(i + 1, j), at(i, j + 1))
      }
    }
  }
  return { pieces: (i: number, j: number) => pieces.get(i * m + j), at }
}

/**
 * Lines cut and lines added in one place, each cut paired with the added line most like it, in
 * order (the alignment with the most alikeness), the rest left whole.
 */
const hunk = (
  cuts: readonly Line[],
  adds: readonly Line[],
  a0: number,
  b0: number,
  rows: Row[],
) => {
  // Too many to pair: each whole.
  if (cuts.length * adds.length > 40_000) {
    for (const [i, l] of cuts.entries()) {
      rows.push({ k: "-", t: l.t, ...(l.s && { s: l.s }), a: a0 + i })
    }
    for (const [j, l] of adds.entries()) {
      rows.push({ k: "+", t: l.t, ...(l.s && { s: l.s }), b: b0 + j })
    }
    return
  }
  const { pieces, at } = alignment(cuts, adds)
  let i = 0
  let j = 0
  for (;;) {
    const c = cuts[i]
    const d = adds[j]
    const p = pieces(i, j)
    if (
      c !== undefined &&
      d !== undefined &&
      p !== undefined &&
      at(i, j) === alike(p) + at(i + 1, j + 1)
    ) {
      rows.push({ k: "~", p, ...(d.s && { s: d.s }), a: a0 + i, b: b0 + j, m: alike(p) >= MERGED })
      i += 1
      j += 1
    } else if (c !== undefined && (d === undefined || at(i, j) === at(i + 1, j))) {
      rows.push({ k: "-", t: c.t, ...(c.s && { s: c.s }), a: a0 + i })
      i += 1
    } else if (d === undefined) {
      return
    } else {
      rows.push({ k: "+", t: d.t, ...(d.s && { s: d.s }), b: b0 + j })
      j += 1
    }
  }
}

export interface Changes {
  readonly rows: readonly Row[]
  /** Words added and cut. */
  readonly added: number
  readonly removed: number
}

/** What changed from `before` to `after`: as Markdown reads (`prose`), else line by line. */
export const changes = (before: string, after: string, isProse: boolean): Changes => {
  const lines = (s: string): Line[] =>
    isProse
      ? prose(s)
      : s
          .replace(/\r?\n$/u, "")
          .split(/\r?\n/u)
          .map((t) => ({ t }))
  const a = lines(before)
  const b = lines(after)
  const parts = diffArrays(a.map(keyOf), b.map(keyOf))
  const rows: Row[] = []
  let ai = 0
  let bi = 0
  let cuts: Line[] = []
  let adds: Line[] = []
  let cutAt = 0
  let addAt = 0
  const flush = () => {
    if (cuts.length > 0 || adds.length > 0) {
      hunk(cuts, adds, cutAt + 1, addAt + 1, rows)
    }
    cuts = []
    adds = []
  }
  for (const part of parts) {
    const count = part.value.length
    if (part.removed) {
      if (cuts.length === 0 && adds.length === 0) {
        cutAt = ai
        addAt = bi
      }
      cuts.push(...a.slice(ai, ai + count))
      ai += count
    } else if (part.added) {
      if (cuts.length === 0 && adds.length === 0) {
        cutAt = ai
        addAt = bi
      }
      adds.push(...b.slice(bi, bi + count))
      bi += count
    } else {
      flush()
      for (let k = 0; k < count; k += 1) {
        const l = b[bi + k]
        if (l !== undefined) {
          rows.push({ k: "=", t: l.t, ...(l.s && { s: l.s }), a: ai + k + 1, b: bi + k + 1 })
        }
      }
      ai += count
      bi += count
    }
  }
  flush()
  let added = 0
  let removed = 0
  for (const r of rows) {
    if (r.k === "+") {
      added += wordsIn(r.t)
    } else if (r.k === "-") {
      removed += wordsIn(r.t)
    } else if (r.k === "~") {
      for (const [t, op] of r.p) {
        if (op === 1) {
          added += wordsIn(t)
        } else if (op === -1) {
          removed += wordsIn(t)
        }
      }
    }
  }
  return { rows, added, removed }
}
