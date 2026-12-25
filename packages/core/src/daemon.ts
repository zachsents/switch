// The daemon, a machine's host alone (with the agent turns the core places there), or the brain
// readied for this build.
import { BunRuntime } from "@effect/platform-bun"
import { discover, loginsSettled } from "@switch/agent"
import { sendErrorsTo } from "@switch/brain"
import { Effect, Layer, Logger } from "effect"

import { CoreConfig, osName } from "./config.ts"
import { failureLogger, logTestError, markRunning } from "./errors.ts"
import { dial, makeHost } from "./host.ts"
import { holdBrain } from "./one-core.ts"
import { credential } from "./paired.ts"
import { blankingLogs } from "./log-blanks.ts"
import { redactLogs } from "./redaction.ts"
import { RELEASE } from "./release.ts"
import { layerServer, prepare } from "./server.ts"

/** SIGUSR2: a deliberate error through this process's own logger, proving its path. In a scope. */
export const testOnSignal = Effect.gen(function* listening() {
  const run = Effect.runForkWith(yield* Effect.context())
  const onSignal = () => {
    run(logTestError("host"))
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => process.on("SIGUSR2", onSignal)),
    () => Effect.sync(() => process.off("SIGUSR2", onSignal)),
  )
})

const host = Effect.gen(function* hosting() {
  const c = yield* CoreConfig
  if (c.core === null) {
    return yield* Effect.die(new Error("No core: set core in config.json or SWITCH_CORE"))
  }
  const { core } = c
  const made = yield* makeHost({
    dir: c.dir,
    machine: c.machine,
    os: osName(),
    provides: c.provides,
    core,
    ...(!process.argv.includes("--extensions-only") && {
      turns: { logins: c.logins.length > 0 ? c.logins : discover() },
    }),
  })
  // Its own failures go to the core over its link, waiting while it has none.
  sendErrorsTo(made.report, { machine: c.machine, version: RELEASE ?? "dev" })
  yield* markRunning(c.dir, "host", "host.log")
  yield* Effect.forkScoped(blankingLogs(c.dir))
  yield* testOnSignal
  const address = Effect.gen(function* addressing() {
    const url = new URL("/hosts", core)
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:"
    url.searchParams.set("token", yield* credential(c.dir, core, c.machine))
    return url.href
  })
  // Once it took the core's release: on a Mac its extensions run on, for the next host to take up.
  return yield* dial(made, address).pipe(Effect.tap(() => Effect.sync(made.leave)))
}).pipe(
  Effect.scoped,
  // It took the core's release: what it ran is stopped (on a Mac, its extensions left running), and
  // launchd or systemd starts the new one.
  Effect.andThen(Effect.sync(() => process.exit(0))),
  Effect.provide(Logger.layer([failureLogger("host")], { mergeWithExisting: true })),
  Effect.provide(CoreConfig.layer),
)

// The CLI on the core's machine: `switch approve <code>`, `switch deny <code>`, `switch revoke <id>`,
// `switch rotate extension:<name>`, through the core's own routes. The brain's `pairings` source lists
// them.
const admin = (verb: string, arg: string) =>
  Effect.gen(function* administering() {
    const c = yield* CoreConfig
    const res = yield* Effect.promise(
      async () =>
        await fetch(`${c.local}/auth/${verb}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            verb === "revoke" || verb === "rotate" ? { id: arg } : { code: arg },
          ),
        }),
    )
    const said = yield* Effect.promise(async () => await res.text())
    yield* Effect.sync(() => {
      console.log(said)
    })
  }).pipe(Effect.provide(CoreConfig.layer))

const stopping = () => {
  console.info("core stopping: draining services")
}

export const run = (command: string | undefined) => {
  // What it logs (the core's, a host's, a prepare's) never holds a secret.
  redactLogs()
  if (command === "host") {
    BunRuntime.runMain(host)
  } else if (
    command === "approve" ||
    command === "deny" ||
    command === "revoke" ||
    command === "rotate"
  ) {
    BunRuntime.runMain(admin(command, process.argv.at(3) ?? ""))
  } else if (command === "prepare") {
    BunRuntime.runMain(prepare)
  } else if (command === undefined) {
    BunRuntime.runMain(
      Effect.gen(function* serving() {
        const c = yield* CoreConfig
        // A machine that's a host of a core elsewhere is no core: Dec 11, a bare `switch` run there
        // by hand (for its usage) started one on the host's own folder, whose host half took the
        // extensions over and deleted every one's package from under the live runs.
        if (c.core !== null) {
          console.error(
            `This machine is a host of ${c.core}: a bare switch starts a core. Run switch host [--extensions-only]|prepare|event|guard|approve|deny|revoke|rotate`,
          )
          process.exit(2)
        }
        yield* holdBrain(c.brain)
        // Stopping (a deploy's swap), a Claude login's refresh under way is saved first: cut off,
        // its rotated token is lost, and the core started next spends the revoked one.
        process.once("SIGTERM", stopping)
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* settle() {
            process.off("SIGTERM", stopping)
            console.info("core stopping: saving logins")
            yield* loginsSettled
            console.info("core stopped")
          }),
        )
        return yield* Layer.launch(layerServer())
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([failureLogger("core")], { mergeWithExisting: true })),
        Effect.provide(CoreConfig.layer),
      ),
    )
  } else {
    // Only a bare `switch` is the core: one started by `switch --help` would reap the live core's
    // turns as its own leftovers.
    console.error(
      `Unknown command ${command}: switch [host [--extensions-only]|prepare|event|guard|approve|deny|revoke|rotate]`,
    )
    process.exit(2)
  }
}
