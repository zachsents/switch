// Hosted synthetic replay only. Compare the entire view, changing one SQL statement at a time.
import { Database } from "bun:sqlite"
import { versionsForPages } from "../packages/brain/src/messages.ts"
import { brainParts } from "../packages/core/src/server.ts"
import { clientView } from "../packages/core/src/view.ts"
import { removedFrom } from "../packages/brain/src/membership.ts"

const originalChat = `SELECT l.*, coalesce((SELECT max(revision) FROM post_changes WHERE post=l.seq), l.seq) AS revision, d.detail, u.seq AS unsent, mm.model, ms.name AS sender, mg.mode AS gallery FROM (
         SELECT seq, time, space, source, text, turn, widget, attachments, item FROM messages
           WHERE space = ?1 AND seq < ?2
         UNION ALL
         SELECT m.seq, m.time, m.space, m.source, m.text, m.turn, m.widget, m.attachments, m.item
           FROM mentions x JOIN messages m ON m.seq = x.seq
           WHERE x.space = ?1 AND x.seq < ?2 AND m.space != ?1
       ) l LEFT JOIN message_details d ON d.seq = l.seq
         LEFT JOIN message_unsends u ON u.seq = l.seq
         LEFT JOIN message_models mm ON mm.seq = l.seq
         LEFT JOIN message_senders ms ON ms.seq = l.seq
         LEFT JOIN message_galleries mg ON mg.seq = l.seq
       WHERE NOT ${removedFrom("l.seq", "?1")}
       ORDER BY l.seq DESC LIMIT ?3`

const db = new Database(":memory:", { strict: true })
const source = await Bun.file(new URL("../packages/brain/src/brain.ts", import.meta.url)).text()
const schema = /const SCHEMA = \u0060(?<sql>[^\u0060]+)\u0060/u.exec(source)?.groups?.sql
if (schema === undefined || schema === "") {
  throw new Error("Missing schema")
}
db.run(schema)
for (const part of brainParts) {
  for (const projection of part.projections) {
    db.run(projection.create)
    if (projection.indexes !== undefined && projection.indexes !== "") {
      db.run(projection.indexes)
    }
  }
}
db.run(`
  CREATE TABLE numbers(n INTEGER PRIMARY KEY);
  WITH RECURSIVE i(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM i WHERE n < 100000)
  INSERT INTO numbers SELECT n FROM i;
  INSERT INTO spaces(id,name,about,ephemeral,archived)
    SELECT 's'||n,'room','','0',n>40 FROM numbers WHERE n<=45;
  INSERT INTO threads(thread,title,cwd,model,permissions,status,turn,result)
    SELECT 'task-'||n,'task','','','','done','turn-'||n,'result' FROM numbers WHERE n<=2000;
  INSERT INTO threads(thread,title,cwd,model,permissions)
    VALUES ('run.','edge','','',''),('run','edge','','',''),('RUN-1','edge','','','');
  INSERT INTO turn_spans SELECT 'turn-'||n,'task-'||n,n,n FROM numbers WHERE n<=2000;
  INSERT INTO turn_words SELECT n,'task-'||n,'turn-'||n,'user',n%2,n%3=0 FROM numbers WHERE n<=2000;
  UPDATE turn_spans SET last=3000 WHERE turn='turn-3';
  INSERT INTO turn_words VALUES(3000,'task-3','turn-3','steer',0,0);
  INSERT INTO expectations(id,space,thread,what,otherwise,set_at,set_seq)
    VALUES('open','s1','task-8','wait','',1,1);
  INSERT INTO thread_items SELECT n,'task-4','old','{}' FROM numbers WHERE n<=20000;
  INSERT INTO thread_items VALUES(20001,'task-4','current','{}'),(20002,'task-5','legacy','{}');
  INSERT INTO turn_spans VALUES('current','task-4',20001,20001);
  INSERT INTO events SELECT seq,turn,seq,'turn.started',1,'agent','{}' FROM thread_items WHERE seq>20000;
  UPDATE threads SET status='running',turn='current' WHERE thread='task-4';
  UPDATE threads SET status='running',turn='legacy' WHERE thread='task-5';
  INSERT INTO messages(seq,time,space,source,text)
    SELECT n,n,'s'||(n%40+1),iif(n%3=0,'agent','user'),hex(zeroblob(120)) FROM numbers;
  INSERT INTO mentions SELECT n,'s1' FROM numbers WHERE n%17=0;
  INSERT INTO removals SELECT n,'s1',n FROM numbers WHERE n>98700;
  INSERT INTO message_details SELECT n,'extra' FROM numbers WHERE n%11=0;
  INSERT INTO message_unsends SELECT n,n FROM numbers WHERE n%13=0;
  INSERT INTO action_items(id,space,status,decision,opened_at,closed_at,data)
    SELECT 'i'||n,'s1',iif(n<=10,'open','done'),'d',n,n,
      json_object('id','i'||n,'space','s1','decision','d','title','title','body',hex(zeroblob(150)))
    FROM numbers WHERE n<=1500;
`)

const query = db.query.bind(db)
// Keep the old per-turn lookups as an independent reference for joined snapshot flags.
const priorTurns = (sql: string) => {
  const plain = `${sql.slice(0, sql.indexOf("u.updates,") + "u.updates".length)} ${sql.slice(
    sql.indexOf("FROM threads t LEFT JOIN thread_spaces"),
    sql.indexOf("LEFT JOIN turn_spans"),
  )}${sql.slice(sql.indexOf("LEFT JOIN thread_blocks"))}`
  const rows = query<{ turn: string | null }, []>(plain).all()
  return rows.map((r) => {
    const woken =
      r.turn !== null &&
      query<{ woken: number }, [string]>(
        `SELECT start.blank = 1 AND NOT EXISTS (
         SELECT 1 FROM turn_words steer WHERE steer.turn = span.turn AND steer.thread = span.thread
           AND steer.seq BETWEEN span.first AND span.last AND steer.kind = 'steer') AS woken
       FROM turn_spans span JOIN turn_words start ON start.seq = span.first
       WHERE span.turn = ?`,
      ).get(r.turn)?.woken === 1
    const sensed =
      woken &&
      r.turn !== null &&
      query<{ sensed: number }, [string]>(
        `SELECT EXISTS (SELECT 1 FROM turn_spans span JOIN turn_words i ON i.turn = span.turn
         AND i.thread = span.thread AND i.seq BETWEEN span.first AND span.last
         WHERE span.turn = ? AND i.kind IN ('wake', 'user') AND i.sensed = 1) AS sensed`,
      ).get(r.turn)?.sensed === 1
    return { ...r, woken: Number(woken), sensed: Number(sensed) }
  })
}
let previous = false
let originalThreads = false
let oldChat = false
const plans = new Set<string>()
Object.defineProperty(db, "query", {
  value: (sql: string) => {
    let statement = sql
    if (previous) {
      if (sql.startsWith("SELECT t.thread, t.parent, t.title")) {
        return { all: () => priorTurns(sql) }
      }
      if (sql.startsWith("SELECT e.time FROM events e WHERE e.seq = coalesce")) {
        statement =
          "SELECT e.time FROM events e WHERE e.seq = (SELECT min(seq) FROM thread_items WHERE thread = ? AND turn = ?)"
      }
      if (sql.startsWith("SELECT DISTINCT w.thread")) {
        statement = sql.replace("CROSS JOIN threads", "JOIN threads")
      }
      if (sql.includes("SELECT max(m.seq) FROM messages")) {
        statement = "SELECT space, max(seq) AS seq FROM messages GROUP BY space"
      }
    }
    if (sql.startsWith("SELECT t.thread, t.parent, t.title") && originalThreads) {
      statement = sql.split("WHERE t.rowid IN")[0] ?? sql
    }
    if (sql.startsWith("WITH recent AS MATERIALIZED") && oldChat) {
      statement = originalChat
    }
    if (sql.includes("WHERE t.rowid IN") && !plans.has(statement)) {
      plans.add(statement)
      console.log(query(`EXPLAIN QUERY PLAN ${statement}`).all())
    }
    return query(statement)
  },
})

const read = db.transaction(() => clientView.snapshot.run(db))
for (const count of [6000, 60_000]) {
  db.query(`INSERT INTO threads(thread,title,cwd,model,permissions,status,result)
    SELECT 'run-'||n,'hidden','','','','done',hex(zeroblob(512)) FROM numbers
    WHERE n BETWEEN ? AND ?`).run(count === 6000 ? 1 : 6001, count)
  let reference = ""
  const medians = []
  for (const mode of ["original", "chat only", "threads only", "both", "prior turns"]) {
    previous = mode === "prior turns"
    originalThreads = mode === "original" || mode === "chat only"
    oldChat = mode === "original" || mode === "threads only"
    const result = JSON.stringify(read())
    if (mode === "original") {
      reference = result
    }
    if (result !== reference || result.includes('"hidden"')) {
      throw new Error(`Snapshot changed: ${mode}`)
    }
    const times = []
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now()
      read()
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    medians.push(times[9] ?? 0)
    console.log(
      "snapshot",
      count,
      mode,
      "p50/p95/max",
      times[9],
      times[18],
      times[19],
      "ops/s",
      20_000 / times.reduce((a, b) => a + b, 0),
    )
  }
  if (plans.size !== 2 || (count === 60_000 && (medians[3] ?? 0) >= (medians[0] ?? 0))) {
    throw new Error("Check thread plans and snapshot cost")
  }
}
// Compare a shared read with the exact per-page statement on overlapping pages,
// including an empty page, two edit types, absent history and a page boundary.
db.run(`
  INSERT INTO events(seq,id,time,type,v,source,payload)
    SELECT 100000+n,'edit-'||n,n,iif(n%2=0,'message.edited','message.revised'),1,'agent',
      json_object('seq', 100000-(n%1000), 'was', iif(n%13=0,NULL,'previous-'||n))
    FROM numbers WHERE n<=2500`)
const pages = Array.from({ length: 40 }, (_, i) =>
  Array.from({ length: 50 }, (_line, j) => 100_000 - i * 25 - j),
)
pages.push([], [99_999, 100_001], [100_001])
const oneByOne = () =>
  pages.map((seqs) => {
    const out = new Map<number, string[]>()
    if (seqs.length === 0) {
      return out
    }
    const wanted = new Set(seqs)
    for (const r of query<{ seq: number; was: string | null }, [number]>(
      `SELECT json_extract(payload, '$.seq') AS seq, json_extract(payload, '$.was') AS was FROM events
     WHERE type IN ('message.edited', 'message.revised') AND seq > ?1 ORDER BY seq`,
    ).all(Math.min(...seqs))) {
      if (wanted.has(r.seq) && r.was !== null) {
        out.set(r.seq, [...(out.get(r.seq) ?? []), r.was])
      }
    }
    return out
  })
const expected = oneByOne()
const actual = versionsForPages(db, pages)
if (!Bun.deepEquals(actual, expected)) {
  throw new Error("Edit histories differ")
}
for (const replay of [oneByOne, () => versionsForPages(db, pages)]) {
  const times = []
  for (let n = 0; n < 20; n += 1) {
    const start = performance.now()
    replay()
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  console.log(
    "history",
    replay === oneByOne ? "separate" : "shared",
    "p50/p95/max",
    times[9],
    times[18],
    times[19],
  )
}
db.close()
