// A deploy restarts the core, and waits for no backup (Dec 22). So a nightly waiting its turn may be
// lost with its core, and one that runs on past its core has no one left to read what it says. The
// core's own worker, on a backup.sh that notes how it's asked.
import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Sessions } from "@switch/agent"
import { openSurprises, raise } from "@switch/autonomy"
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

const openRead = defineRead("test/backup/open", (db) =>
  openSurprises(db).map((s) => ({ id: s.id, text: s.text, times: s.times })),
)

/** What's open once a core's nightly, ending in `script`, has been read; `before` raised first. */
const after = async (dir: string, script: string, before: string | null = null) => {
  const ended = path.join(dir, "ended")
  rmSync(ended, { force: true })
  writeFileSync(
    path.join(dir, "current", "backup.sh"),
    `trap 'echo >"$SWITCH_DIR/ended"' EXIT\n${script}\n`,
  )
  const config = Layer.succeed(CoreConfig, configIn(dir))
  const brain = Brain.layer({
    path: configIn(dir).brain,
    events: brainParts.flatMap((p) => p.events),
    projections: brainParts.flatMap((p) => p.projections),
    commands: brainParts.flatMap((p) => p.commands),
  })
  return await Effect.runPromise(
    Effect.gen(function* running() {
      if (before !== null) {
        yield* raise({ id: before, kind: "stopped", text: before })
      }
      return yield* Effect.gen(function* reading() {
        for (let tries = 0; tries < 200 && !existsSync(ended); tries += 1) {
          yield* Effect.sleep("50 millis")
        }
        // Its end read by the core.
        yield* Effect.sleep("500 millis")
        return yield* (yield* Brain).read(openRead)
      }).pipe(Effect.provide(backupWorker))
    }).pipe(Effect.provide(Layer.mergeAll(brain, config, sessions))),
  )
}

const stale = (hours: number) => `The second copy hasn't pulled in ${String(hours)} hours`

test("one outage is one surprise, whatever its hours, open until a backup works", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "backup-key-"))
  try {
    mkdirSync(path.join(dir, "current"))
    writeFileSync(path.join(dir, "backup-last"), `${String(due() - 60)}\n`)
    const fails = (hours: number) => `echo "${stale(hours)}" >&2; exit 1`
    const open = (hours: number, times: number) => [
      {
        id: "backup:The second copy hasn't pulled in # hours",
        text: `A backup failed: ${stale(hours)}`,
        times,
      },
    ]
    expect(await after(dir, fails(63), `backup:${stale(56)}`)).toEqual(open(63, 1))
    expect(await after(dir, "exit 79")).toEqual(open(63, 1))
    expect(await after(dir, fails(65))).toEqual(open(65, 2))
    expect(await after(dir, "exit 0")).toEqual([])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
