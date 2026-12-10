// One-off (Dec 10): what completions left in the brain before their prompts and transcripts stopped
// being kept, taken out a page at a time between the brain's writes. Each completion's transcript
// (thread_items, a copy of its log) goes. Each start's prompt that begins as an earlier one does
// (the same instructions, copied into thousands of starts: 2 GB of an 8 GB brain) keeps only what
// differs: `<same seq="N" chars="K"/>` stands for the first K characters of start N's prompt, which
// is kept whole. Nothing is lost. Removed once no completion's row is left in thread_items.
import { Brain } from "@switch/brain"
import { Effect, Layer } from "effect"

// Slow on purpose: at 100 rows a second its cold reads of the old starts and the pages it frees
// (zeroed) kept the core machine's disk busy at 40 MB/s each way, and the core's own reads, missing
// memory, stalled 1 to 12 s every few seconds (Dec 10, 12:25 to 12:33). About 3 rows a second.
const PAGE = 10
/** Prompts are matched by how they begin: one kind of completion's instructions. */
const KEY = 120
/** The least a start shares with the one it names. */
const LEAST = 2000

const shared = (a: string, b: string) => {
  const n = Math.min(a.length, b.length)
  let i = 0
  while (i < n && a.codePointAt(i) === b.codePointAt(i)) {
    i += 1
  }
  return i
}

const textOf = (payload: string) => {
  const p: unknown = JSON.parse(payload)
  return typeof p === "object" && p !== null && "text" in p && typeof p.text === "string"
    ? { p, text: p.text }
    : null
}

const sweep = Effect.gen(function* sweeping() {
  const brain = yield* Brain
  // By how each kind begins, the last start kept whole.
  const whole = new Map<string, { readonly seq: number; readonly text: string }>()
  let after = 0
  let items = 0
  let starts = 0
  let more = true
  while (more) {
    const from = after
    const page = yield* brain.migrate((db) => {
      const rows = db
        .query<{ seq: number; kind: string | null }, [number, number]>(
          `SELECT seq, json_extract(body, '$.kind') AS kind FROM thread_items
           WHERE seq > ? AND thread >= 'run-' AND thread < 'run.' ORDER BY seq LIMIT ?`,
        )
        .all(from, PAGE)
      const read = db.query<{ payload: string }, [number]>(
        "SELECT payload FROM events WHERE seq = ? AND type = 'turn.started'",
      )
      const update = db.query("UPDATE events SET payload = ? WHERE seq = ?")
      const drop = db.query("DELETE FROM thread_items WHERE seq = ?")
      let changed = 0
      for (const r of rows) {
        const row = r.kind === "user" ? read.get(r.seq) : null
        const start = row === null ? null : textOf(row.payload)
        if (start !== null && start.text.length >= LEAST) {
          const key = start.text.slice(0, KEY)
          const named = whole.get(key)
          const k = named === undefined ? 0 : shared(named.text, start.text)
          // One that shares less than half of itself starts its kind over, kept whole.
          if (named === undefined || k < LEAST || k * 2 < start.text.length) {
            whole.set(key, { seq: r.seq, text: start.text })
          } else {
            const text = `<same seq="${String(named.seq)}" chars="${String(k)}"/>${start.text.slice(k)}`
            update.run(JSON.stringify({ ...start.p, text }), r.seq)
            changed += 1
          }
        }
        drop.run(r.seq)
      }
      return { last: rows.at(-1)?.seq ?? from, n: rows.length, changed }
    })
    after = page.last
    items += page.n
    starts += page.changed
    more = page.n === PAGE
    // Between pages the core's own writes and reads go first.
    yield* Effect.sleep("3 seconds")
  }
  if (items > 0) {
    yield* Effect.logInfo(
      `completions swept: ${String(items)} transcript rows out, ${String(starts)} starts' prompts named by an earlier one`,
    )
  }
})

export const completionsSweep = Layer.effectDiscard(Effect.forkScoped(sweep))
