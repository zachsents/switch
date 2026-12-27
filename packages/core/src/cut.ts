// Cut tasks: one whose turn was cut off partway (a restart, a token refresh, a machine that couldn't
// start its agent) and that nothing carried on. A cut turn carries on by itself (sessions.ts), but
// not one cut MAX_CUTS times in a row, and its parent hears nothing, as an interrupted end is taken
// for a cancel. The supervisor (supervise.ts) raises each to the task's parent or space. It resolves
// once the task goes on or is cancelled (it reads as stopped then).
import type { Database } from "bun:sqlite"
import { carriedOn } from "@switch/agent"
import { spaceOfWork } from "@switch/autonomy"
import type { SpaceId } from "@switch/brain"
import { HOME, ThreadId } from "@switch/brain"

const MIN = 60_000
/** Its carry-on starts within a minute or two when a host has room: this long without one, none comes. */
export const CUT_MS = 10 * MIN
/** One cut longer ago than this was left, and says nothing new. */
export const LEFT_MS = 24 * 60 * MIN

export interface Cut {
  readonly parent: ThreadId
  readonly thread: ThreadId
  readonly title: string
  readonly space: SpaceId
  readonly since: number
  readonly how: string
}

/** Tasks cut off past CUT_MS as of `now`, with nothing waiting to carry them on (one is queued). */
export const cutsOf = (db: Database, now: number): Cut[] =>
  db
    .query<
      { thread: string; parent: ThreadId; title: string; ended_at: number; result: string },
      [number, number]
    >(
      `SELECT thread, parent, title, ended_at, result FROM threads t
       WHERE thread LIKE 'task-%' AND parent IS NOT NULL AND status = 'interrupted'
         AND ended_at <= ? AND ended_at > ?
         AND NOT EXISTS (SELECT 1 FROM thread_waiting w WHERE w.thread = t.thread)`,
    )
    .all(now - CUT_MS, now - LEFT_MS)
    .filter((r) => carriedOn({ status: "interrupted", result: r.result }))
    .map((r) => {
      const thread = ThreadId.make(r.thread)
      return {
        thread,
        parent: r.parent,
        title: r.title,
        space: spaceOfWork(db, thread) ?? HOME,
        since: r.ended_at,
        how: r.result,
      }
    })

/** What the surprise says. */
export const cutText = (c: Cut, now: number) =>
  `[${c.title}](switchboard://thread/${c.thread}) was interrupted ${Math.round((now - c.since) / MIN)} min ago ("${c.how}") and nothing has carried it on. Read it (task_status), then steer it (task_steer) to go on from where it was, or cancel it (task_cancel) if its work is no longer wanted. This closes once it moves. Nothing here is the user's.`
