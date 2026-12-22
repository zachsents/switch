// A deploy restarts the core, and waits for no backup (Dec 22). So a nightly waiting its turn may be
// lost with its core, and one that runs on past its core has no one left to read what it says. The
// core's own worker, on a backup.sh that notes how it's asked.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Sessions } from "@switch/agent"
import { openSurprises } from "@switch/autonomy"
import { Brain, defineRead } from "@switch/brain"
import { Effect, Layer } from "effect"

import { backupWorker } from "./backup.ts"
import { CoreConfig } from "./config.ts"
import type { CoreConfigShape } from "./config.ts"
import { brainParts } from "./server.ts"

const configIn = (dir: string): CoreConfigShape => ({
  host: "127.0.0.1",
  port: 0,
  dir,
  brain: path.join(dir, "brain.db"),
  blobs: { dir: path.join(dir, "blobs") },
  cwd: dir,
  profile: "test",
  apps: [],
  extensionOptions: {},
  logins: [],
  readOnly: false,
  canary: false,
  machine: "core-box",
  provides: [],
  core: null,
  local: "",
  pagesUrl: "",
  pagesPort: null,
  hooksUrl: null,
})

/** When the last nightly was due, in epoch s. */
const due = () => {
  const now = Temporal.Now.zonedDateTimeISO()
  const today = now.withPlainTime("03:30")
  const last = Temporal.ZonedDateTime.compare(today, now) > 0 ? today.subtract({ days: 1 }) : today
  return last.epochMilliseconds / 1000
}

const sessions = Layer.mock(Sessions, {
  woken: () => false,
  answering: () => false,
  delegation: async () => await Promise.resolve(new Response()),
  kick: () => Effect.void,
})

const surprisesRead = defineRead("test/backup/surprises", (db) =>
  openSurprises(db).map((s) => s.text),
)

/** A core starts whose last snapshot finished at `last`: how it asks for one, and what it raises. */
const starts = async (last: number | null) => {
  const dir = mkdtempSync(path.join(tmpdir(), "backup-owed-"))
  const asked = path.join(dir, "asked")
  try {
    mkdirSync(path.join(dir, "current"))
    writeFileSync(
      path.join(dir, "current", "backup.sh"),
      `[ -p /dev/fd/2 ] && to=pipe || to=file
echo "$1 since $SWITCH_BACKUP_SINCE, its words to a $to" >"$SWITCH_DIR/asked"
echo "a tool's warning" >&2
echo "The backup disk isn't mounted" >&2
exit 1
`,
    )
    if (last !== null) {
      writeFileSync(path.join(dir, "backup-last"), `${String(last)}\n`)
    }
    const raised = await Effect.runPromise(
      Effect.gen(function* running() {
        const brain = yield* Brain
        for (let tries = 0; tries < (last === null || last >= due() ? 10 : 200); tries += 1) {
          const open = yield* brain.read(surprisesRead)
          if (open.length > 0) {
            return open
          }
          yield* Effect.sleep("50 millis")
        }
        return []
      }).pipe(
        Effect.provide(
          backupWorker.pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Brain.layer({
                  path: configIn(dir).brain,
                  events: brainParts.flatMap((p) => p.events),
                  projections: brainParts.flatMap((p) => p.projections),
                  commands: brainParts.flatMap((p) => p.commands),
                }),
                Layer.succeed(CoreConfig, configIn(dir)),
                sessions,
              ),
            ),
          ),
        ),
      ),
    )
    return { asked: existsSync(asked) ? readFileSync(asked, "utf-8") : null, raised }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a core asks again for a nightly no snapshot has finished since, and hears why it failed", async () => {
  expect(await starts(due() - 60)).toEqual({
    asked: `nightly since ${String(due())}, its words to a file\n`,
    raised: ["A backup failed: The backup disk isn't mounted"],
  })
})

test("a core whose last nightly was done, or that never had one, waits for the next", async () => {
  expect(await starts(due() + 60)).toEqual({ asked: null, raised: [] })
  expect(await starts(null)).toEqual({ asked: null, raised: [] })
})
