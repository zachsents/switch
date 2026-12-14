// Hosted synthetic replay only. Compare the entire view, changing one SQL statement at a time.
import { Database } from "bun:sqlite"
import { brainParts } from "../packages/core/src/server.ts"
import { clientView } from "../packages/core/src/view.ts"
import { removedFrom } from "../packages/brain/src/membership.ts"

const originalChat = `SELECT l.*, d.detail, u.seq AS unsent, mm.model, ms.name AS sender, mg.mode AS gallery FROM (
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
const schema = /const SCHEMA = \x60(?<sql>[^\x60]+)\x60/u.exec(source)?.groups?.sql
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
let originalThreads = false
let oldChat = false
const plans = new Set<string>()
Object.defineProperty(db, "query", {
  value: (sql: string) => {
    let statement = sql
    if (sql.startsWith("SELECT t.thread, t.parent, t.title") && originalThreads) {
      statement = sql.split("WHERE t.rowid IN")[0] ?? sql
    }
    if (sql.startsWith("WITH recent AS MATERIALIZED") && oldChat) {
      statement = originalChat
    }
    if (sql.includes("WHERE t.rowid IN") && !plans.has(statement)) {
      plans.add(statement)
      console.log(query("EXPLAIN QUERY PLAN " + statement).all())
    }
    return query(statement)
  },
})

const read = db.transaction(() => clientView.snapshot.run(db))
for (const count of [6000, 60000]) {
  db.query(`INSERT INTO threads(thread,title,cwd,model,permissions,status,result)
    SELECT 'run-'||n,'hidden','','','','done',hex(zeroblob(512)) FROM numbers
    WHERE n BETWEEN ? AND ?`).run(count === 6000 ? 1 : 6001, count)
  let reference = ""
  const medians = []
  for (const mode of ["original", "chat only", "threads only", "both"]) {
    originalThreads = mode === "original" || mode === "chat only"
    oldChat = mode === "original" || mode === "threads only"
    const result = JSON.stringify(read())
    if (mode === "original") {
      reference = result
    }
    if (result !== reference || result.includes('"hidden"')) {
      throw new Error("Snapshot changed: " + mode)
    }
    const times = []
    for (let i = 0; i < 20; i += 1) {
      const start = performance.now()
      read()
      times.push(performance.now() - start)
    }
    times.sort((a,b) => a-b)
    medians.push(times[9] ?? 0)
    console.log("snapshot",count,mode,"p50/p95/max",times[9],times[18],times[19],"ops/s",20000/times.reduce((a,b)=>a+b,0))
  }
  if (plans.size !== 2 || (count === 60000 && (medians[3] ?? 0) >= (medians[0] ?? 0))) {
    throw new Error("Check thread plans and snapshot cost")
  }
}
db.close()
