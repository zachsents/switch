// Whether a piece of work still goes on, for what this extension stops or deletes once it's over: its
// processes (strays.ts) and its scratch folder (sweeps.ts). One answer for all of them.
import { Schema } from "effect"

/** Which of these works still go on; null when that can't be told. */
export type Going = (works: readonly string[]) => Promise<ReadonlySet<string> | null>

/**
 * How a work reads once it's over. Any other status goes on: running, waiting on a watch or script of
 * its own, to be carried on (limited, interrupted), or blocked, which is unfinished by its own word.
 * A blocked one goes on even with nothing of its own running: what it left up is what it resumes
 * with, and once its block is cleared or it's dropped it reads as it ended.
 */
const OVER = new Set(["done", "failed"])

const WorkRows = Schema.Struct({
  isError: Schema.optionalKey(Schema.Boolean),
  structuredContent: Schema.Struct({
    rows: Schema.Array(Schema.Struct({ thread: Schema.String, status: Schema.String })),
  }),
})

/** Asks the brain's work list (its query tool, as a widget calls it). */
export const going: Going = async (works) => {
  try {
    const core = process.env.SWITCH_URL ?? "http://127.0.0.1:4871"
    const r = await fetch(`${core}/widgets/brain/query`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(process.env.SWITCH_TOKEN !== undefined && {
          authorization: `Bearer ${process.env.SWITCH_TOKEN}`,
        }),
      },
      body: JSON.stringify({
        from: "work",
        where: [{ field: "thread", op: "in", value: works }],
        fields: ["thread", "status"],
        limit: 500,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    const body: unknown = await r.json()
    const rows = Schema.decodeUnknownOption(WorkRows)(body)
    if (!r.ok || rows._tag === "None" || rows.value.isError === true) {
      return null
    }
    return new Set(
      rows.value.structuredContent.rows.filter((w) => !OVER.has(w.status)).map((w) => w.thread),
    )
  } catch {
    return null
  }
}
