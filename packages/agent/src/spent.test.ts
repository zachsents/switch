// Dec 12: turns didn't record which account ran them, so their cost couldn't be split by account.
// A turn's end names its account; one recorded before that counts against its start's login.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"

import { spentByAccount } from "./accounts.ts"

const db = new Database(":memory:")
db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
  type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL);
  CREATE INDEX events_type ON events (type, seq);`)
let seq = 0
const put = (id: string, type: string, payload: object) => {
  seq += 1
  db.query("INSERT INTO events VALUES (?, ?, 0, ?, 1, 'agent', ?)").run(
    seq,
    id,
    type,
    JSON.stringify(payload),
  )
}
const usage = { input: 10, output: 100, cacheRead: 1000, cacheWrite: 0 }
put("t1:start", "turn.started", { turn: "t1", host: "mini:claude-b", account: "claude-b" })
put("t1:9", "turn.ended", { turn: "t1", costUsd: 2, usage, account: "claude-b" })
// Before accounts were recorded: its host's login, past the machine.
put("t2:start", "turn.started", { turn: "t2", host: "mini:claude-b" })
put("t2:3", "turn.ended", { turn: "t2", costUsd: 1, usage })
put("t3:start", "turn.started", { turn: "t3", host: "codex" })
put("t3:4", "turn.ended", { turn: "t3", costUsd: 0.5, usage })
// Two machines' own default logins are two accounts.
put("t4:start", "turn.started", { turn: "t4", host: "laptop:codex" })
put("t4:5", "turn.ended", { turn: "t4", costUsd: 0.25, usage })

test("each account's turns, cost and tokens, most first", () => {
  const tokens = { input: 10, output: 100, cacheRead: 1000, cacheWrite: 0 }
  expect(spentByAccount(db, 0)).toEqual([
    {
      account: "claude-b",
      turns: 2,
      costUsd: 3,
      input: 20,
      output: 200,
      cacheRead: 2000,
      cacheWrite: 0,
    },
    { account: "codex", turns: 1, costUsd: 0.5, ...tokens },
    { account: "laptop:codex", turns: 1, costUsd: 0.25, ...tokens },
  ])
})

test("only the turns that ended in the span", () => {
  expect(spentByAccount(db, 3, 5).map((r) => [r.account, r.turns])).toEqual([["claude-b", 1]])
})
