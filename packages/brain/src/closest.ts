// The real names a wrong one is nearest, said back to whoever wrote it.

const CLOSEST = 5

const tokens = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length > 0)

const distance = (a: string, b: string) => {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i]
    for (let j = 1; j <= b.length; j += 1) {
      next.push(
        Math.min(
          (row[j] ?? 0) + 1,
          (next[j - 1] ?? 0) + 1,
          (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
        ),
      )
    }
    row = next
  }
  return row[b.length] ?? 0
}

/**
 * The real names nearest `name`: most words shared (`text` and `texts` alike), then fewest edits; a
 * name sharing none only when it's a few edits off, and less than half of it. `first` are known to be nearer than any.
 */
export const closest = (name: string, real: Iterable<string>, first: readonly string[] = []) => {
  const want = tokens(name)
  const shared = (other: string) =>
    tokens(other).filter((t) =>
      want.some((w) => Math.min(w.length, t.length) >= 4 && (w.startsWith(t) || t.startsWith(w))),
    ).length
  const ranked = [...new Set(real)]
    .filter((r) => r !== name && !first.includes(r))
    .map((r) => ({ r, shared: shared(r), edits: distance(name, r) }))
    .filter(
      (x) => x.shared > 0 || (x.edits <= Math.max(2, name.length / 3) && x.edits * 2 < name.length),
    )
    .toSorted((a, b) => b.shared - a.shared || a.edits - b.edits)
    .map((x) => x.r)
  return [...first, ...ranked].slice(0, CLOSEST)
}
