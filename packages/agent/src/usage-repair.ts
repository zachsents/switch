// Codex turns metered before the adapter knew a resumed thread's baseline (codex.ts `usageMeter`):
// the first turn on each new connection to a resumed thread was charged the thread's whole life,
// a running total, and its cost with it. Those turns' ends are put right here, once each: what the
// turn itself used is that total less what the thread had used by the turn before.
import type { Database } from "bun:sqlite"

import { listCost } from "@switch/models"

// Done once, by the first core whose codex adapter meters with `usageMeter`: every codex turn that
// ended before it started was metered the old way.
const DONE = "CREATE TABLE IF NOT EXISTS codex_usage_repaired (at INTEGER NOT NULL)"

interface Usage {
  input: number
  cacheRead: number
  output: number
}

interface Row {
  readonly seq: number
  readonly session: string | null
  readonly model: string | null
  readonly payload: string
}

type Json = Record<string, unknown>
const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => (isJson(v) ? v : {})
const num = (v: unknown) => (typeof v === "number" ? v : 0)
const usageOf = (v: unknown): Usage => {
  const u = obj(v)
  return { input: num(u.input), cacheRead: num(u.cacheRead), output: num(u.output) }
}
// Codex counts cached tokens inside its input; the record keeps them apart.
const seen = (u: Usage) => u.input + u.cacheRead

/**
 * Puts right the codex turns ended before `before` whose usage was the thread's running total.
 * Per Codex thread (the start's `session`) in order: a turn reporting at least everything the thread
 * had used before it, in every count, with what's left over holding at least its last call
 * (`context`), reported the total; any other, its own. The repaired keep what was recorded as
 * `metered`. Returns how many it repaired and the dollars taken off.
 */
export const repairCodexUsage = (db: Database, before: number) => {
  const rows = db
    .query<Row, [number]>(
      `SELECT e.seq, json_extract(s.payload, '$.session') AS session,
         json_extract(s.payload, '$.model') AS model, e.payload
       FROM events e INDEXED BY events_type
         JOIN events s ON s.id = json_extract(e.payload, '$.turn') || ':start'
       WHERE e.type = 'turn.ended' AND e.time < ?
         AND json_extract(s.payload, '$.host') LIKE '%:codex%' ORDER BY e.seq`,
    )
    .all(before)
  const used = new Map<string, Usage>()
  const update = db.query("UPDATE events SET payload = ? WHERE seq = ?")
  const thread = db.query("UPDATE threads SET cost_usd = max(0, cost_usd - ?) WHERE thread = ?")
  let repaired = 0
  let usd = 0
  for (const r of rows) {
    const p = obj(JSON.parse(r.payload))
    const key = r.session ?? `thread:${String(p.thread)}`
    const had = used.get(key) ?? { input: 0, cacheRead: 0, output: 0 }
    const metered = isJson(p.metered) ? p.metered : undefined
    const said = usageOf(metered === undefined ? p.usage : metered.usage)
    const left = seen(said) - seen(had)
    const total =
      seen(had) > 0 &&
      said.input >= had.input &&
      said.cacheRead >= had.cacheRead &&
      said.output >= had.output &&
      (left >= num(p.context) || (left === 0 && said.output === had.output))
    if (!total) {
      used.set(key, {
        input: had.input + said.input,
        cacheRead: had.cacheRead + said.cacheRead,
        output: had.output + said.output,
      })
      continue
    }
    used.set(key, said)
    if (metered !== undefined) {
      continue
    }
    const own = {
      input: Math.max(0, said.input - had.input),
      cacheRead: said.cacheRead - had.cacheRead,
      output: said.output - had.output,
    }
    const cost = listCost(r.model ?? "", { ...own, cacheWrite: 0 })
    const was = num(p.costUsd)
    update.run(
      JSON.stringify({
        ...p,
        costUsd: cost,
        usage: { ...own, cacheWrite: 0 },
        metered: { costUsd: was, usage: p.usage },
      }),
      r.seq,
    )
    thread.run(was - cost, String(p.thread))
    repaired += 1
    usd += was - cost
  }
  return { repaired, usd }
}

/** Once per brain: the codex turns before this core's start put right (`repairCodexUsage`). */
export const repairCodexUsageOnce = (db: Database, now = Date.now()) => {
  db.run(DONE)
  if (db.query("SELECT 1 FROM codex_usage_repaired").get() !== null) {
    return { repaired: 0, usd: 0 }
  }
  const r = repairCodexUsage(db, now)
  db.query("INSERT INTO codex_usage_repaired (at) VALUES (?)").run(now)
  return r
}
