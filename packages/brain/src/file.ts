// How the brain's file is opened to write, by the core and by every copy of it.
import type { Database } from "bun:sqlite"

/** The settings a connection that writes the brain takes; `elsewhere`: its WAL checkpointed by
 * another process (the core's checkpointer). */
export const writerPragmas = (db: Database, elsewhere: boolean) => {
  // First: another process's moment on the file (a WAL recovery, a checkpoint) is waited out, not
  // a "database is locked" that fails a deploy's prepare with the core stopped.
  db.run("PRAGMA busy_timeout = 5000")
  db.run("PRAGMA journal_mode = WAL")
  // WAL with NORMAL survives an app crash; a power cut can lose the last commits.
  db.run("PRAGMA synchronous = NORMAL")
  if (elsewhere) {
    db.run("PRAGMA wal_autocheckpoint = 0")
  }
  // The WAL cut back as it starts over (after a checkpoint took all of it), so each commit appends
  // to it. Reused as it was, its 4120-byte frames straddle the file's 4 KB pages, and the kernel
  // reads each old page back before it writes over it: once a busy disk had pushed those pages out
  // of memory (a deploy's backup, a canary), a commit of a few frames waited on as many reads, the
  // core's thread held 1.2 to 2.2 s with its statements done in 8 ms (Dec 10 15:48, 18:51, 23:08).
  // macOS's own SQLite cuts it to 32 KB by default; the one Bun bundles on Linux never did.
  db.run("PRAGMA journal_size_limit = 0")
}
