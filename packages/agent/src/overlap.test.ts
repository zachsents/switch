// A new task is refused as a running one's only when it's the same work: a repository or a log both
// briefs name isn't. On Dec 8 "Message edits go through the same checks as new messages" was refused
// as "No-poll: local-event extensions", both briefs naming ~/.switch/repo.git.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { ThreadId } from "@switch/brain"

import { sameWork } from "./overlap.ts"

const SPACE = ThreadId.make("space:s")
const NEW = ThreadId.make("task-new")

/** A brain holding one running task, with its brief and the files it edited. */
const running = (title: string, brief: string, edited: readonly string[] = []) => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE threads (thread TEXT, parent TEXT, title TEXT, cwd TEXT, model TEXT,
    permissions TEXT, host TEXT, session TEXT, status TEXT, turn TEXT, result TEXT, reset_at INT,
    context INT, cost_usd REAL, seen INT, ended_at INT)`)
  db.run(`CREATE TABLE thread_items (seq INTEGER, thread TEXT, turn TEXT, body TEXT)`)
  db.run(
    `INSERT INTO threads (thread, parent, title, status, cwd, permissions) VALUES ('task-old', ?, ?, 'running', '/w', '{}')`,
    [SPACE, title],
  )
  db.run(`INSERT INTO thread_items VALUES (1, 'task-old', 't', ?)`, [
    JSON.stringify({ kind: "user", text: brief, delta: "" }),
  ])
  for (const [i, file] of edited.entries()) {
    db.run(`INSERT INTO thread_items VALUES (?, 'task-old', 't', ?)`, [
      i + 2,
      JSON.stringify({ kind: "tool", id: `e${i}`, name: "Edit", input: { file_path: file } }),
    ])
  }
  return db
}

test("a repository or a log both briefs name isn't the same work", () => {
  const db = running(
    "No-poll: local-event extensions",
    "The real Switch repo is the bare ~/.switch/repo.git on this Mac; the lint is packages/kit/bin/no-poll.ts; see ~/Library/Logs/switch/deploy.log.",
  )
  const brief =
    "In the Switch core (repo ~/.switch/repo.git), brain_edit_message skips the checks; watch ~/Library/Logs/switch/deploy.log."
  expect(
    sameWork(
      db,
      "/w",
      "Message edits go through the same checks as new messages",
      brief,
      NEW,
      SPACE,
    ),
  ).toBeNull()
})

test("a file the running task edited or its brief names is", () => {
  const db = running("Gate rewrites", "Change packages/core/src/gate.ts so …", [
    "/w/packages/agent/src/say.ts",
  ])
  expect(
    sameWork(db, "/w", "Edits checked", "Route edits through packages/agent/src/say.ts", NEW, SPACE)
      ?.thread,
  ).toBe(ThreadId.make("task-old"))
  expect(sameWork(db, "/w", "Other", "Tighten packages/core/src/gate.ts", NEW, SPACE)?.thread).toBe(
    ThreadId.make("task-old"),
  )
})
