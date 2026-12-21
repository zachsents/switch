// The supervisor's and the guard's known false positives, each as it happened, in one file that runs
// in a second: check a matcher's change here before replaying a brain (scripts/supervise-replay.ts).
// The duplicate check at delegation has its own in packages/agent/src/overlap.test.ts.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { HOME, ThreadId } from "@switch/brain"

import { sleepLoop } from "./guard.ts"
import { fixtureBrain } from "./supervise-replay.ts"
import { factsOf, findingsOf } from "./supervise.ts"
import type { Watched } from "./supervise.ts"

const MIN = 60_000

test("the guard: a loop that names sleep without running it runs (Dec 8)", () => {
  for (const c of [
    `ssh mini 'for p in $(pgrep -x sleep); do pp=$(ps -o ppid= -p $p); echo ...; done'`,
    `for p in $(pgrep -x sleep); do ps -o ppid= -p $p; done`,
    `while read -r l; do grep -c sleep "$l"; done < files`,
  ]) {
    expect([c, sleepLoop(c)]).toEqual([c, false])
  }
})

// task-6cc36540e343: ten subagents out at 14:07, their work merged one by one, then a watch on its
// deploy from 14:21:49; raised as batching at 14:31 and serial at 14:33.
const at = (h: number, m: number, s = 0) => ((h * 60 + m) * 60 + s) * 1000
const extensions: Watched = {
  thread: ThreadId.make("task-6cc36540e343"),
  parent: null,
  title: "Extensions: finish generalizing",
  space: HOME,
  host: "mini",
  brief: "",
  said: "I'm only waiting on a deploy right now, so there's nothing to fan out yet.",
  items: [],
  files: [],
  startedAt: at(14, 5, 16),
  runAt: at(14, 5, 16),
  turnAt: at(14, 32, 48),
  unbegun: false,
  lastAt: at(14, 33, 20),
  lastWhat: "Bash",
  pending: null,
  outcomeAt: at(14, 21, 25),
  outcomes: 7,
  fannedAt: at(14, 7, 22),
  subagents: Array.from({ length: 10 }, (_, i) => at(14, 6, 23) + i * 6000),
  outcomeTimes: [
    at(14, 11, 41),
    at(14, 13, 45),
    at(14, 14, 42),
    at(14, 15, 32),
    at(14, 16, 52),
    at(14, 21, 25),
    at(14, 27),
  ],
  waits: [[at(14, 21, 50), at(14, 40)]],
  busy: [],
  fanned: [],
  changedAt: null,
  pacedAt: null,
  serialSeen: false,
  batchings: 0,
}

test("the supervisor: a task waiting on its deploy, its subagents' work merged, isn't serial or batching", () => {
  for (const now of [at(14, 13, 16), at(14, 31, 39), at(14, 33, 40)]) {
    const t = {
      ...extensions,
      waits: extensions.waits.filter(([a]) => a <= now),
      lastAt: now - 10_000,
    }
    const found = findingsOf(
      { running: [t], queued: [], polls: [], pairs: [], open: [], over: [], gone: [] },
      now,
      new Map(),
      new Map([[t.thread, 1]]),
    )
    expect([now, found.map((f) => f.id)]).toEqual([now, []])
  }
})

/** A brain with one task that left a background loop at `ran`, and its machine's lists of loops. */
const brain = (
  ran: number,
  lists: readonly (readonly [number, readonly string[]])[],
  result?: string,
  command = `until grep -q live ~/Library/Logs/switch/deploy.log; do sleep 30; done`,
) => {
  const db = new Database(":memory:")
  db.run(`CREATE TABLE threads (thread TEXT PRIMARY KEY, parent TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL,
    model TEXT NOT NULL, permissions TEXT NOT NULL, host TEXT, session TEXT, status TEXT NOT NULL DEFAULT 'idle',
    turn TEXT, result TEXT NOT NULL DEFAULT '', reset_at INTEGER, context INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NOT NULL DEFAULT 0)`)
  db.run(
    "CREATE TABLE thread_items (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, turn TEXT NOT NULL, body TEXT NOT NULL)",
  )
  db.run(`CREATE TABLE events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, time INTEGER NOT NULL,
    type TEXT NOT NULL, v INTEGER NOT NULL, source TEXT NOT NULL, payload TEXT NOT NULL)`)
  db.run(
    "CREATE TABLE thread_waiting (seq INTEGER PRIMARY KEY, thread TEXT NOT NULL, body TEXT NOT NULL)",
  )
  db.run(
    "CREATE TABLE thread_spaces (thread TEXT PRIMARY KEY, parent TEXT, opened INTEGER NOT NULL, home TEXT)",
  )
  db.run(`CREATE TABLE expectations (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT, what TEXT NOT NULL,
    by INTEGER, source TEXT, otherwise TEXT NOT NULL, check_q TEXT, when_q TEXT, promise INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open', woke_at INTEGER, woke_rows TEXT, judge_at INTEGER, set_at INTEGER NOT NULL,
    set_seq INTEGER NOT NULL, closed_at INTEGER, said INTEGER)`)
  db.run(`CREATE TABLE surprises (id TEXT PRIMARY KEY, space TEXT NOT NULL, thread TEXT, kind TEXT NOT NULL,
    text TEXT NOT NULL, status TEXT NOT NULL, times INTEGER NOT NULL, raised_at INTEGER NOT NULL,
    seq INTEGER NOT NULL, dismissed_at INTEGER)`)
  db.run(
    `INSERT INTO threads (thread, parent, title, cwd, model, permissions, host, status)
     VALUES ('task-p', 'space:s', 'Wait on a deploy', '/w', 'm', '{}', 'mini:claude-a', 'running')`,
  )
  const rows: [number, string, string, string][] = [
    [ran - 1000, "task-p", "turn.started", JSON.stringify({ kind: "user", text: "go", delta: "" })],
    [
      ran,
      "task-p",
      "tool",
      JSON.stringify({
        kind: "tool",
        id: "t1",
        name: "Bash",
        input: { command, run_in_background: true },
      }),
    ],
    ...(result === undefined
      ? []
      : [
          [
            ran + 100,
            "task-p",
            "turn.result",
            JSON.stringify({ kind: "result", id: "t1", output: result }),
          ] as [number, string, string, string],
        ]),
  ]
  let seq = 0
  for (const [time, thread, type, body] of rows) {
    seq += 1
    db.run("INSERT INTO events VALUES (?, ?, ?, ?, 1, 'test', '{}')", [seq, `e${seq}`, time, type])
    db.run("INSERT INTO thread_items VALUES (?, ?, 't', ?)", [seq, thread, body])
  }
  for (const [time, commands] of lists) {
    seq += 1
    db.run("INSERT INTO events VALUES (?, ?, ?, 'host.loops', 1, 'test', ?)", [
      seq,
      `e${seq}`,
      time,
      JSON.stringify({
        machine: "mini",
        commands: commands.map((c) => `/bin/zsh -c ${c}`),
      }),
    ])
  }
  return { db, command }
}

const polls = (db: Database, now: number) => factsOf(db, now).polls.map((p) => p.tool)

test("the supervisor: a loop that's gone, or from before a restart, isn't raised; one running is", () => {
  const ran = at(12, 50)
  // Gone: the host's list since it ran doesn't hold it (Dec 8: raised again at 15:49).
  expect(polls(brain(ran, [[at(15, 45), []]]).db, at(15, 49))).toEqual([])
  // Running: on the host's latest list.
  const { command } = brain(ran, [])
  expect(polls(brain(ran, [[at(15, 45), [command]]]).db, at(15, 49))).toEqual(["t1"])
  // Just started, before its host's next look: counts.
  expect(polls(brain(ran, [[at(12, 40), []]]).db, ran + MIN)).toEqual(["t1"])
  // No list since it ran, long ago: gone with the core's restart, not news.
  expect(polls(brain(ran, [[at(12, 40), []]]).db, at(15, 49))).toEqual([])
})

test("the supervisor: a background loop the guard refused never ran, so it isn't raised (Dec 8)", () => {
  const ran = at(18, 25, 37)
  const refused =
    "PreToolUse:Bash hook error: A loop that sleeps is polling: wait for a deploy with autonomy expect"
  expect(polls(brain(ran, [[at(16, 56), []]], refused).db, ran + MIN)).toEqual([])
  // One that started in the background still counts until its host's list shows it gone.
  const started = "Command running in background with ID: b1."
  expect(polls(brain(ran, [[at(16, 56), []]], started).db, ran + MIN)).toEqual(["t1"])
})

// task-945912c58fd4 (Dec 18): a `while read` loop that deletes, then one `sleep 20` after its
// `done`, in the turn's own shell: no loop sleeps, yet the supervisor's looser pattern raised it.
// The supervisor reads a loop as the guard does (`sleeps`).
test("the supervisor: a sleep after a loop's done isn't a loop that sleeps (Dec 18)", () => {
  const ran = at(16, 49)
  const command = `while read d; do taskpolicy -d throttle rm -rf -- "$d"; done < /tmp/clones.txt; sleep 20; df -k / | tail -1`
  expect(polls(brain(ran, [], undefined, command).db, ran + MIN)).toEqual([])
  // One whose body sleeps still counts.
  const looping = `while read d; do rm -rf -- "$d"; sleep 20; done < /tmp/clones.txt`
  expect(polls(brain(ran, [], undefined, looping).db, ran + MIN)).toEqual(["t1"])
})

// task-57c969c605ee: walked a list until about 17:00 (here 18:00), done, then steered one new item at 19:49;
// raised at 19:50 as serial ("182 min") and batching ("241 min"). Every window (serial, batching,
// poll) starts afresh at a resume, in one place (`runOf`).
test("the supervisor: a finished task resumed on one new item fires nothing (Dec 8)", () => {
  const start = at(17, 0)
  const loop = "until grep -q live ~/Library/Logs/switch/deploy.log; do sleep 30; done"
  const brainOf = (resumedTurn: string) => {
    const rows: [number, string, Record<string, unknown>][] = [
      [start, "a", { kind: "user", text: "make every part report its errors" }],
      [
        start + MIN,
        "a",
        { kind: "tool", id: "l", name: "Bash", input: { command: loop, run_in_background: true } },
      ],
      [
        start + MIN + 500,
        "a",
        { kind: "result", id: "l", output: "Command running in background with ID: b1." },
      ],
      ...[5, 15, 25, 35, 45, 55].flatMap((m, i): [number, string, Record<string, unknown>][] => [
        [
          start + m * MIN,
          "a",
          { kind: "tool", id: `c${i}`, name: "autonomy_close_item", input: { id: `i-${i}` } },
        ],
        [start + m * MIN + 500, "a", { kind: "result", id: `c${i}`, output: "ok" }],
      ]),
      [start + 60 * MIN, "a", { kind: "text", text: "done" }],
      [at(19, 49), resumedTurn, { kind: "user", text: "one more: the desktop app's errors" }],
      [
        at(19, 49) + 30_000,
        resumedTurn,
        { kind: "tool", id: "r", name: "Read", input: { file_path: "/w/a.ts" } },
      ],
      [at(19, 49) + 31_000, resumedTurn, { kind: "result", id: "r", output: "…" }],
    ]
    let seq = 0
    const events = rows.map(([time]) => {
      seq += 1
      return { seq, id: `e${seq}`, time, type: "turn", v: 1, source: "t", payload: "{}" }
    })
    // The old run's loop still shows on its machine: even so, the resumed run doesn't raise it.
    events.push({
      seq: seq + 1,
      id: "loops",
      time: at(19, 48),
      type: "host.loops",
      v: 1,
      source: "t",
      payload: JSON.stringify({ machine: "mini", commands: [`/bin/zsh -c ${loop}`] }),
    })
    return fixtureBrain({
      threads: [
        {
          thread: "task-r",
          parent: "space:s",
          title: "Errors",
          cwd: "/w",
          model: "m",
          permissions: "{}",
          host: "mini:a",
          status: "running",
        },
      ],
      thread_items: rows.map(([, turn, body], i) => ({
        seq: i + 1,
        thread: "task-r",
        turn,
        body: JSON.stringify(body),
      })),
      events,
    })
  }
  const kinds = (db: Database) => {
    const now = at(19, 50)
    const f = factsOf(db, now)
    return findingsOf(
      { ...f, pairs: [] },
      now,
      new Map(),
      new Map(f.running.map((t) => [t.thread, 1])),
    )
      .map((x) => x.id.split(":")[1])
      .toSorted((a = "", b = "") => a.localeCompare(b))
  }
  expect(kinds(brainOf("b"))).toEqual([])
  // Counted as one run across the resume, as before: all three fire.
  expect(kinds(brainOf("a"))).toEqual(["batching", "poll", "serial"])
})
