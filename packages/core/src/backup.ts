// Backups of every store, by the live release's backup.sh (scripts/backup.sh says what and where):
// nightly, and after each deploy's swap with the brain as it was before the migration (POST
// /backup, from ship.sh). The core runs them so they have its disk access. One that fails is a
// surprise for the agent, never the user's chat; the next that works (one skipped doesn't count)
// resolves it. No deploy waits for one: it may outlive the core that started it, and a nightly one
// lost with its core is asked for again by the next.
import { tmpdir } from "node:os"
import path from "node:path"
import { Sessions } from "@switch/agent"
import { openSurprises, resolveSurprise } from "@switch/autonomy"
import { Brain, defineRead, HOME } from "@switch/brain"
import { posixBin, posixShell } from "@switch/agent/windows"
import { Effect, Layer, Semaphore } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

import { CoreConfig } from "./config.ts"
import { troubled } from "./trouble.ts"

const SURPRISE = "backup:"

/**
 * On Windows: Git for Windows' sh at its nice's lowest priority, or a command that says it's missing.
 * Git carries no flock: the lane below and the brain's one core keep backups one at a time.
 */
const windowsBackup = (args: readonly string[]) => {
  const shell = posixShell()
  const bin = posixBin()
  return shell === null || bin === null
    ? ["cmd.exe", "/d", "/c", "echo No POSIX shell: Git for Windows isn't installed 1>&2 & exit 1"]
    : [path.join(bin, "nice.exe"), "-n", "19", shell, ...args]
}
/**
 * How a run that waited out backup.lock's hour ends: lockf's EX_TEMPFAIL, and flock's with -E. flock's own
 * is a bare 1, which said nothing (Dec 19: "A backup failed: exit 1", a pull holding the lock).
 */
const LOCK_WAITED = 75
/**
 * How a run backup.sh skipped ends. Read as one that worked, it closed what the last had raised,
 * which the next raised again (Dec 31: one stale second copy, three surprises).
 */
const SKIPPED = 79
/** When the nightly one runs, by this machine's clock. */
const NIGHTLY = Temporal.PlainTime.from("03:30")

/**
 * A failure's key: what it says, its numbers aside. The hours since a pull or the room left move on
 * each run, and are the same failure.
 */
const keyOf = (why: string) => `${SURPRISE}${why.replaceAll(/\d+(?:\.\d+)?/gu, "#")}`

/** The backup failures still open. */
const openRead = defineRead("core/backup/open", (db) =>
  openSurprises(db).filter((s) => s.id.startsWith(SURPRISE)),
)

interface Asked {
  readonly label: string
  /** The deploy's copy of the brain, or the live one. */
  readonly brain?: string | null
  /** Not run once a snapshot has finished since (epoch s). */
  readonly since?: number
}

const run = ({ label, brain = null, since }: Asked) =>
  Effect.gen(function* backingUp() {
    const c = yield* CoreConfig
    const script = path.join(c.dir, "current", "backup.sh")
    const lock = path.join(c.dir, "backup.lock")
    const result = yield* Effect.promise(async () => {
      const args = [script, label, ...(brain === null || brain === "" ? [] : [brain])]
      // A snapshot and its restic children get their own cgroup. Never
      // throttle the service that launched them, or change the lock lifetime.
      const limited = process.platform === "linux" && c.provides.includes("service-only")
      // What it says goes to a file, never a pipe: past this core's end no one reads a pipe, and a
      // tool's stray warning into it would kill the tool.
      const words = Bun.file(path.join(tmpdir(), `switch-backup-said-${crypto.randomUUID()}`))
      const proc = Bun.spawn(
        // At background priority: it mustn't starve the machine's work.
        process.platform === "win32"
          ? windowsBackup(args)
          : [
              ...(limited
                ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", "-p", "CPUQuota=25%"]
                : []),
              ...(process.platform === "darwin"
                ? ["/usr/sbin/taskpolicy", "-b", "/usr/bin/lockf", "-t", "3600", lock]
                : [
                    "nice",
                    "-n",
                    "19",
                    "ionice",
                    "-c",
                    "3",
                    "flock",
                    "-w",
                    "3600",
                    "-E",
                    `${LOCK_WAITED}`,
                    lock,
                  ]),
              "/bin/sh",
              ...args,
            ],
        {
          stdout: "ignore",
          stderr: words,
          env: {
            ...process.env,
            SWITCH_DIR: c.dir,
            ...(since !== undefined && { SWITCH_BACKUP_SINCE: `${since}` }),
            ...(limited && { SWITCH_BACKUP_MIB: "16", GOMAXPROCS: "1" }),
          },
        },
      )
      const code = await proc.exited
      const said = await words.text()
      await words.delete()
      return { code, said: said.trim().split("\n").at(-1) ?? "" }
    })
    if (result.code === SKIPPED) {
      return
    }
    const brainService = yield* Brain
    const open = yield* brainService.read(openRead)
    if (result.code === 0) {
      for (const s of open) {
        yield* resolveSurprise(s.id)
      }
      return
    }
    let why = result.said === "" ? `exit ${result.code}` : result.said
    if (result.said === "" && result.code === LOCK_WAITED) {
      why =
        "backup.lock stayed held for an hour (another backup, a deploy or a pull), so this one didn't run"
    }
    const id = keyOf(why)
    yield* troubled({ id, space: HOME, text: `A backup failed: ${why}` })
    // The same failure, open under a key that still had its numbers.
    for (const s of open) {
      if (s.id !== id && keyOf(s.id.slice(SURPRISE.length)) === id) {
        yield* resolveSurprise(s.id)
      }
    }
  }).pipe(Effect.ignore({ log: "Warn", message: "A backup couldn't run" }))

/** One at a time in this core; backup.lock keeps others off too. */
const lane = Semaphore.makeUnsafe(1)
const queued = (asked: Asked) => lane.withPermits(1)(run(asked))

/** The nightly one's last time, by this machine's clock. */
const lastNightly = () => {
  const now = Temporal.Now.zonedDateTimeISO()
  const today = now.withPlainTime(NIGHTLY)
  return Temporal.ZonedDateTime.compare(today, now) <= 0 ? today : today.subtract({ days: 1 })
}

const untilNightly = () =>
  lastNightly().add({ days: 1 }).epochMilliseconds - Temporal.Now.instant().epochMilliseconds

/**
 * The nightly one whose time came before this core did, when no snapshot has finished since: a
 * deploy may have restarted the core with it waiting its turn here, or cut it off. One still
 * running past its core is waited for, and this one skipped once it's done (backup.sh, `since`).
 */
const owedNightly = async (dir: string): Promise<Asked | null> => {
  const last = Bun.file(path.join(dir, "backup-last"))
  const since = Math.floor(lastNightly().epochMilliseconds / 1000)
  // None ever finished: a new install's first comes at its time.
  return (await last.exists()) && Number(await last.text()) < since
    ? { label: "nightly", since }
    : null
}

/** The nightly backup: not in a canary. */
export const backupWorker = Layer.effectDiscard(
  Effect.gen(function* nightly() {
    const c = yield* CoreConfig
    if (c.canary) {
      return
    }
    yield* Effect.forkScoped(
      Effect.gen(function* nights() {
        const owed = yield* Effect.promise(async () => await owedNightly(c.dir))
        if (owed !== null) {
          yield* queued(owed)
        }
        // periodic: the nightly backup, on the clock by design.
        yield* Effect.forever(
          Effect.gen(function* waiting() {
            yield* Effect.sleep(untilNightly())
            yield* queued({ label: "nightly" })
          }),
        )
      }),
    )
  }),
)

// The deploy, on this machine (admin only, auth.ts): `label` names the snapshot, `brain` the copy
// it took before its migration. Answers at once; the backup runs on.
export const backupRoute = Layer.unwrap(
  Effect.gen(function* routing() {
    const config = yield* CoreConfig
    const brain = yield* Brain
    const sessions = yield* Sessions
    return HttpRouter.add(
      "POST",
      "/backup",
      Effect.gen(function* starting() {
        const request = yield* HttpServerRequest.HttpServerRequest
        const params = new URL(request.url, "http://core").searchParams
        const label = (params.get("label") ?? "").replaceAll(/[^\w.-]/gu, "")
        if (label === "") {
          return HttpServerResponse.text("No label", { status: 400 })
        }
        yield* Effect.forkDetach(
          queued({ label, brain: params.get("brain") }).pipe(
            Effect.provideService(CoreConfig, config),
            Effect.provideService(Brain, brain),
            Effect.provideService(Sessions, sessions),
          ),
        )
        return HttpServerResponse.text("Started", { status: 202 })
      }),
    )
  }),
)
