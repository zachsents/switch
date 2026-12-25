// Saves the tasks the supervisor flagged wrongly (or rightly, to keep firing) from a brain into a
// small JSON fixture that supervise-fixture.test.ts replays in seconds, instead of a whole brain's
// past in minutes. Keeps only what the supervisor reads: each task's rows, its entries with their
// small fields (a result's output and a long input clipped), its expectations, and the machines'
// lists of loops.
// With --bare, nothing said, run or named stays: only what the pace and overlap findings match (each
// command's commit or write, a file as its hash, the items named). For tasks about private work.
//   bun scripts/supervise-fixture.ts <brain.db> <out.json.gz> [--bare] task-… …
import { Database } from "bun:sqlite"
import { writeFileSync } from "node:fs"
import { gzipSync } from "node:zlib"

import { ACTED, ITEM, OUTCOME_SHELL, WRITES } from "../packages/core/src/supervise.ts"

const [source, out, ...rest] = process.argv.slice(2)
const bare = rest.includes("--bare")
const tasks = rest.filter((a) => a !== "--bare")
if (source === undefined || out === undefined || tasks.length === 0) {
  throw new Error(
    "usage: bun scripts/supervise-fixture.ts <brain.db> <out.json.gz> [--bare] task-… …",
  )
}
const db = new Database(source, { readonly: true })
const ids = tasks.map(() => "?").join(", ")

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const clip = (v: unknown, n: number): unknown => {
  if (typeof v === "string") {
    return v.length > n ? v.slice(0, n) : v
  }
  if (Array.isArray(v)) {
    return v.slice(0, 20).map((x) => clip(x, n))
  }
  if (typeof v === "object" && v !== null) {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, clip(x, k === "command" ? 2000 : n)]),
    )
  }
  return v
}

const itemsIn = (v: unknown) => [...new Set(JSON.stringify(v ?? "").match(ITEM))].join(" ")

const bareInput = (v: unknown): unknown => {
  if (!isRecord(v)) {
    return {}
  }
  const command = typeof v.command === "string" ? v.command : ""
  const file = v.file_path ?? v.notebook_path
  return {
    ...(isRecord(v.arguments) && { name: v.name, arguments: bareInput(v.arguments) }),
    ...(command !== "" && {
      command: [
        OUTCOME_SHELL.test(command) ? "git commit" : "",
        WRITES.test(command) ? "sed -i" : "",
      ]
        .filter((w) => w !== "")
        .join("; "),
    }),
    ...(typeof file === "string" && { file_path: Bun.hash(file).toString(36) }),
    ...(v.run_in_background === true && { run_in_background: true }),
    ...(typeof v.timeout === "number" && { timeout: v.timeout }),
    ...(typeof v.folder === "string" && { folder: "f" }),
    items: itemsIn(v),
  }
}

/** An entry without its words: its kind, its call's name, and what the findings match in it. */
const bareBody = (body: Record<string, unknown>) => ({
  kind: body.kind,
  id: body.id,
  ...(body.kind === "tool" && { name: body.name, input: bareInput(body.input) }),
  ...(body.kind === "user" && { text: itemsIn(body.text) }),
  // An act on an item, by its answer: which item, and that it took.
  ...(typeof body.output === "string" && { output: ACTED.exec(body.output)?.[0] ?? "" }),
})

const items = db
  .query<{ seq: number; thread: string; turn: string; body: string }, string[]>(
    `SELECT seq, thread, turn, body FROM thread_items WHERE thread IN (${ids}) ORDER BY seq`,
  )
  .all(...tasks)
  .map((r) => {
    const body: unknown = JSON.parse(r.body)
    if (bare && isRecord(body)) {
      return { ...r, body: JSON.stringify(bareBody(body)) }
    }
    const kept =
      isRecord(body) && body.kind === "result"
        ? {
            kind: "result",
            id: body.id,
            output: typeof body.output === "string" ? body.output.slice(0, 120) : "",
          }
        : clip(body, 200)
    return { ...r, body: JSON.stringify(kept) }
  })
const seqs = new Set(items.map((r) => r.seq))
const [lo = 0, hi = 0] = [items[0]?.seq, items.at(-1)?.seq]
const events = db
  .query<
    { seq: number; id: string; time: number; type: string; payload: string },
    [number, number]
  >(
    `SELECT seq, id, time, type, payload FROM events WHERE seq BETWEEN ? AND ?
       AND (type = 'host.loops' OR seq IN (SELECT seq FROM thread_items))`,
  )
  .all(lo, hi + 100_000)
  .filter((e) => (e.type === "host.loops" && !bare) || seqs.has(e.seq))
  .map((e) => ({
    ...e,
    v: 1,
    source: "fixture",
    payload: e.type === "host.loops" ? e.payload : "{}",
  }))

/** A row's parent, a space's name left out. */
const hidden = (t: Record<string, unknown>) =>
  String(t.parent).startsWith("space:") ? { parent: "space:home" } : {}

const fixture = {
  threads: db
    .query<Record<string, unknown>, string[]>(
      `SELECT thread, parent, title, '' AS cwd, '' AS model, '{}' AS permissions, host, status,
         ended_at FROM threads WHERE thread IN (${ids})`,
    )
    .all(...tasks)
    .map((t, i) => (bare ? { ...t, ...hidden(t), title: `Task ${i + 1}`, host: "mini:a" } : t)),
  thread_spaces: db
    .query<Record<string, unknown>, string[]>(
      `SELECT * FROM thread_spaces WHERE thread IN (${ids})`,
    )
    .all(...tasks)
    .map((t) => (bare ? { ...t, ...hidden(t), home: null } : t)),
  expectations: db
    .query<Record<string, unknown>, string[]>(
      `SELECT id, space, thread, '' AS what, '' AS otherwise, status, set_at, set_seq, closed_at
         FROM expectations WHERE thread IN (${ids})`,
    )
    .all(...tasks)
    .map((t) => (bare ? { ...t, space: "home" } : t)),
  thread_items: items,
  events,
}
writeFileSync(out, gzipSync(JSON.stringify(fixture), { level: 9 }))
console.log(
  `${out}: ${fixture.threads.length} tasks, ${items.length} entries, ${events.length} events`,
)
