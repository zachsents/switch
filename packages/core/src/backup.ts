// Backups of every store, by the live release's backup.sh (scripts/backup.sh says what and where):
// nightly, and after each deploy's swap with the brain as it was before the migration (POST
// /backup, from ship.sh). The core runs them so they have its disk access. One that fails is a
// surprise for the agent, never the user's chat; the next that works resolves it.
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
/** When the nightly one runs, by this machine's clock. */
const NIGHTLY = Temporal.PlainTime.from("03:30")

/** The backup failures still open. */
const openRead = defineRead("core/backup/open", (db) =>
  openSurprises(db).filter((s) => s.id.startsWith(SURPRISE)),
)

const run = (label: string, brain: string | null) =>
  Effect.gen(function* backingUp() {
    const c = yield* CoreConfig
    const script = path.join(c.dir, "current", "backup.sh")
    const lock = path.join(c.dir, "backup.lock")
    const result = yield* Effect.promise(async () => {
      const args = [script, label, ...(brain === null || brain === "" ? [] : [brain])]
      // A snapshot and its restic children get their own cgroup. Never
      // throttle the service that launched them, or change the lock lifetime.
      const limited = process.platform === "linux" && c.provides.includes("service-only")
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
          stderr: "pipe",
          env: {
            ...process.env,
            SWITCH_DIR: c.dir,
            ...(limited && { SWITCH_BACKUP_MIB: "16", GOMAXPROCS: "1" }),
          },
        },
      )
      const said = await new Response(proc.stderr).text()
      return { code: await proc.exited, said: said.trim().split("\n").at(-1) ?? "" }
    })
    if (result.code === 0) {
      const brainService = yield* Brain
      const open = yield* brainService.read(openRead)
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
    yield* troubled({ id: `${SURPRISE}${why}`, space: HOME, text: `A backup failed: ${why}` })
  }).pipe(Effect.ignore({ log: "Warn", message: "A backup couldn't run" }))

/** One at a time in this core; backup.lock keeps others off too. */
const lane = Semaphore.makeUnsafe(1)
const queued = (label: string, brain: string | null) => lane.withPermits(1)(run(label, brain))

const untilNightly = () => {
  const now = Temporal.Now.zonedDateTimeISO()
  let next = now.withPlainTime(NIGHTLY)
  if (Temporal.ZonedDateTime.compare(next, now) <= 0) {
    next = next.add({ days: 1 })
  }
  return next.epochMilliseconds - now.epochMilliseconds
}

/** The nightly backup: not in a canary. */
export const backupWorker = Layer.effectDiscard(
  Effect.gen(function* nightly() {
    const c = yield* CoreConfig
    if (c.canary) {
      return
    }
    yield* Effect.forkScoped(
      // periodic: the nightly backup, on the clock by design.
      Effect.forever(
        Effect.gen(function* waiting() {
          yield* Effect.sleep(untilNightly())
          yield* queued("nightly", null)
        }),
      ),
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
          queued(label, params.get("brain")).pipe(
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
