// On Linux, backup.sh keeps a count of what the snapshots hold and adjusts it by only() as a
// snapshot is added or dropped. A deploy's snapshot links its brain.db.zst to the deploy's own .zst,
// so it had two links when it was added (left out) and one when it was dropped (taken off): each
// one left the count 1.5 GB short, until it said 29 GB of what was really 60 GB (Dec 19) and no
// snapshot went for room. This runs the script's own only() on a snapshot whose brain is linked
// from outside, as a deploy's is, and on one whose file another snapshot shares.
import { expect, test } from "bun:test"
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const text = readFileSync(path.join(import.meta.dir, "backup.sh"), "utf-8")
const line = text.split("\n").find((l) => l.trimStart().startsWith("only() {"))
const gnuFind = Bun.spawnSync(["sh", "-c", "find . -maxdepth 0 -printf '%k'"]).exitCode === 0

test.skipIf(!gnuFind)("only() counts a snapshot's brain even when it's linked from outside", () => {
  expect(line).toBeDefined()
  const dir = mkdtempSync(path.join(tmpdir(), "backup-count-"))
  try {
    const a = path.join(dir, "snapshots", "a", "files")
    const b = path.join(dir, "snapshots", "b", "files")
    mkdirSync(a, { recursive: true })
    mkdirSync(b, { recursive: true })
    const mb = Buffer.alloc(1_048_576, 1)
    // The deploy's own copy, outside the snapshots, and the snapshot's link to it.
    writeFileSync(path.join(dir, "deploy.db.zst"), mb)
    linkSync(path.join(dir, "deploy.db.zst"), path.join(a, "brain.db.zst"))
    // A file both snapshots hold: counted for neither.
    writeFileSync(path.join(a, "shared"), mb)
    linkSync(path.join(a, "shared"), path.join(b, "shared"))
    const only = (snap: string) => {
      const r = Bun.spawnSync(["sh", "-c", `${line}\nonly "$1"`, "sh", snap])
      return Number(r.stdout.toString().trim())
    }
    const kb = only(path.join(dir, "snapshots", "a"))
    expect(kb).toBeGreaterThanOrEqual(1024)
    expect(kb).toBeLessThan(2048)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
