// Dec 7, 6:37: a task staged an airline check-in on a held browser tab, put up an approval whose
// send clicked its last button, and hung its wait on the item. The user approved at 10:57; the
// task woke at once, a second before the send ran, and the click failed ("No element's line
// matches", the tab had expired). The failure went to the space alone, as "Sending it failed",
// never to the work that staged it. Rebuilt here as the record had it, names aside.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import type { ActionItem } from "@switch/autonomy"
import { ItemId, SpaceId, ThreadId } from "@switch/brain"

import { stagedBy, wakesFor } from "./asks.ts"

const HOME = SpaceId.make("home")
const TASK = ThreadId.make("task-checkin")
const ID = "i-checkin"

/** A wait hung on an item, as expect stores it. */
const on = (id: string) =>
  JSON.stringify({
    from: "items",
    where: [
      { field: "id", op: "==", value: id },
      { field: "status", op: "!=", value: "open" },
    ],
  })

const record = () => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE expectations (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT,
    what TEXT NOT NULL, by INTEGER, source TEXT, otherwise TEXT NOT NULL, check_q TEXT,
    when_q TEXT, promise INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
    woke_at INTEGER, woke_rows TEXT, judge_at INTEGER, set_at INTEGER NOT NULL,
    set_seq INTEGER NOT NULL, closed_at INTEGER, said INTEGER)`)
  const put = db.query(
    "INSERT INTO expectations (id, space, thread, what, otherwise, when_q, status, set_at, set_seq) VALUES (?, 'home', ?, ?, '', ?, ?, 0, ?)",
  )
  // Woken as they answered, before the send ran.
  put.run("x-1", TASK, "if approved, verify check-in on the held tab", on(ID), "woke", 1)
  put.run("x-2", "task-other", "another card", on("i-other"), "open", 2)
  return db
}

const item: ActionItem = {
  id: ItemId.make(ID),
  space: HOME,
  title: "check in: ok the hazmat acknowledgement?",
  body: "Approve presses Check in.",
  decision: "d",
  kind: "approval",
  send: { app: "browser", tool: "act", args: { session: "checkin", op: "steps" } },
  status: "answered",
  openedAt: 0,
  closedAt: 1,
  answer: { id: ItemId.make(ID), approved: true },
  ran: null,
  followers: [],
  edits: {},
}

const failed = {
  ok: false,
  output:
    'Step 1 (click) failed: No element\'s line matches "/By clicking .Check in., you acknowledge/"',
}

test("the work that staged an item is the one waiting on it", () => {
  expect(stagedBy(record(), ID)).toEqual([TASK])
})

test("a failed approved send goes to the work that staged it, to redo once", () => {
  const line = `The user approved it.\nSending it failed: ${failed.output}`
  const wakes = wakesFor(item, line, failed, stagedBy(record(), ID))
  const task = wakes.find((w) => w.thread === TASK)
  expect(task?.text).toContain("Sending it failed")
  expect(task?.text).toContain("Check first whether it went through")
  expect(task?.text).toContain("commit it once")
  // The space hears it was handed on, so it isn't redone twice.
  const space = wakes.find((w) => w.thread === ThreadId.make("space:home"))
  expect(space?.text).toContain(`Handed to the work that staged it (${TASK})`)
  expect(space?.text).not.toContain("commit it once")
})

test("with no work waiting on it, the space finishes it", () => {
  const wakes = wakesFor(item, "Sending it failed: gone", failed, [])
  expect(wakes).toHaveLength(1)
  expect(wakes[0]?.text).toContain("commit it once")
})

test("a send that went tells the staging work too; a plain answer leaves it to its own wake", () => {
  const sent = wakesFor(item, "Sent: ok", { ok: true, output: "ok" }, [TASK])
  expect(sent.map((w) => w.thread)).toContain(TASK)
  expect(sent.every((w) => w.text === "Sent: ok")).toBe(true)
  expect(wakesFor(item, "The user declined it.", null, [TASK]).map((w) => w.thread)).toEqual([
    ThreadId.make("space:home"),
  ])
})
