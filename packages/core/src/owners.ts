// Whose work a folder on a machine is, and whether that task will take it up again: what a script
// that finds something left there (a finished branch nobody lands) asks before it wakes anyone. The
// script sees the machine and not the record; this reads the record. By Dec 27 a watch for such
// branches had been wrong 8 times of 8: each one's task was running, or waiting on a run or the user.
// A folder's tasks are those the record shows, never a likely one:
// - a task its path names (`task-…`);
// - the task whose command made it: one that made a worktree or a clone, names the folder and was
//   running at the moment the folder was made;
// - the task whose command last committed there, told the same way: a task often takes over another's.
// Two tasks at one moment say nothing. When no task shows, the answer is empty: it's nobody's.
import type { Database } from "bun:sqlite"
import { blockedBy, carriedOn, comesBack } from "@switch/agent"
import { Brain, defineRead, ThreadId } from "@switch/brain"
import { Effect, Layer, Option, Schema } from "effect"
import { HttpRouter } from "effect/http"

import { LEFT_MS } from "./cut.ts"
import { web } from "./web.ts"

/** The longest a command runs in a turn's shell: it started at most this long before what it made. */
const CALL_MS = 10 * 60_000
/** A call may be recorded this long after it began: what it made can be older than its record. */
const LATE_MS = 5000

const MAKES = /\b(?:worktree|clone)\b/u
const COMMITS = /\b(?:commit|merge|rebase|cherry-pick|revert|am|pull|land)\b(?!-)/u

const Folder = Schema.Struct({
  path: Schema.String,
  /** When the folder was made, in ms. */
  made: Schema.optionalKey(Schema.Number),
  /** When its branch got its newest commit, in ms. */
  committed: Schema.optionalKey(Schema.Number),
})
type Folder = typeof Folder.Type

export interface Owner {
  readonly task: string
  readonly title: string
  /**
   * `ended`: nothing brings it back, so what it left is nobody's. Any other, and it's at its work or
   * comes back to it by itself (running, limited, waiting), or it's stuck, which the supervisor
   * raises (blocked: held.ts; cut: cut.ts).
   */
  readonly state: "running" | "limited" | "waiting" | "blocked" | "cut" | "ended"
}

const Call = Schema.Struct({
  thread: ThreadId,
  id: Schema.String,
  input: Schema.Struct({ command: Schema.String }),
})
const decodeCall = Schema.decodeUnknownOption(Schema.fromJsonString(Call))

/** The one task with a command running at `at` that names `folder` and does `what`, else null. */
const taskAt = (db: Database, folder: string, at: number | undefined, what: RegExp) => {
  if (folder === "" || at === undefined) {
    return null
  }
  const names = new RegExp(`(?<![\\w.-])${RegExp.escape(folder)}(?![\\w-])`, "u")
  const ended = db.query<unknown, [number, number, string]>(
    `SELECT 1 FROM events INDEXED BY events_time_type
     WHERE time >= ? AND time < ? AND type = 'turn.result' AND json_extract(payload, '$.id') = ?`,
  )
  const tasks = db
    .query<{ time: number; payload: string }, [number, number, string]>(
      `SELECT time, payload FROM events INDEXED BY events_time_type
       WHERE time >= ? AND time <= ? AND type = 'turn.tool' AND instr(payload, ?) > 0`,
    )
    .all(at - CALL_MS, at + LATE_MS, folder)
    .flatMap((r) =>
      Option.match(decodeCall(r.payload), {
        onNone: () => [],
        onSome: ({ thread, id, input }) =>
          thread.startsWith("task-") &&
          names.test(input.command) &&
          what.test(input.command) &&
          ended.get(r.time, at, id) === null
            ? [thread]
            : [],
      }),
    )
  const [task, ...others] = new Set(tasks)
  return task !== undefined && others.length === 0 ? task : null
}

interface Row {
  readonly thread: ThreadId
  readonly title: string
  readonly status: string
  readonly result: string
  readonly ended_at: number
}

const stateOf = (db: Database, t: Row, now: number): Owner["state"] => {
  if (t.status === "running" || t.status === "limited") {
    return t.status
  }
  if (blockedBy(db, t.thread) !== "") {
    return "blocked"
  }
  if (comesBack(db, t.thread)) {
    return "waiting"
  }
  // Carried on within minutes or raised, and after a day left (cut.ts).
  const cut =
    t.status === "interrupted" &&
    t.ended_at > now - LEFT_MS &&
    carriedOn({ status: "interrupted", result: t.result })
  return cut ? "cut" : "ended"
}

/** The tasks a folder's work is, as the record shows it; none when it shows none. */
export const ownersOf = (db: Database, folder: Folder, now: number): Owner[] => {
  const name = folder.path.split("/").findLast((part) => part !== "") ?? ""
  const ids = new Set<string | null>([
    ...(folder.path.match(/\btask-[a-f\d]{12}\b/gu) ?? []),
    taskAt(db, name, folder.made, MAKES),
    taskAt(db, name, folder.committed, COMMITS),
  ])
  const thread = db.query<Row, [string | null]>(
    "SELECT thread, title, status, result, ended_at FROM threads WHERE thread = ?",
  )
  return [...ids].flatMap((id) => {
    const t = thread.get(id)
    return t === null ? [] : [{ task: t.thread, title: t.title, state: stateOf(db, t, now) }]
  })
}

const ownersRead = defineRead("core/owners", (db, folders: readonly Folder[], now: number) =>
  folders.map((f) => ownersOf(db, f, now)),
)

const decodeFolders = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Folder)))

/** POST /owners `[{path, made?, committed?}]`, from a running script: each folder's tasks, in order. */
export const ownersRoute = Layer.unwrap(
  Effect.gen(function* routing() {
    const brain = yield* Brain
    return HttpRouter.add(
      "POST",
      "/owners",
      web(async (request) => {
        const folders = decodeFolders(await request.text())
        if (Option.isNone(folders)) {
          return Response.json({ error: "Give [{path, made?, committed?}]" }, { status: 400 })
        }
        return Response.json(
          await Effect.runPromise(brain.read(ownersRead, folders.value, Date.now())),
        )
      }),
    )
  }),
)
