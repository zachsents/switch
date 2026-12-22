// `bun run core`, or the compiled `switch`: the daemon. `switch host` is a machine's extension host alone,
// reporting to the core its config names, and running the agent turns the core places there.
// `switch prepare` readies the brain for this build.
// `switch event <name> [json]` is a script's event (scripts.ts). `switch error <surface> <message>
// [stack file]` records a failure (a deploy's) through the core on this machine (error-cli.ts). `switch light <model> <copy>` makes a
// model's light copy for the core (light-mesh.ts), off its thread. `switch measure <brain>` prints
// reflection's measures (measure.ts), off it too. `switch checkpoint <brain>` checkpoints the
// brain's WAL as the core commits (checkpointer.ts), off its thread as well. `switch plot` draws one
// chart for a widget (gateway's jot/plot-draw.ts), off it again.
// `switch guard` is the hook that keeps a turn's shell off deleting the top of the disk or home
// folder, and off heavy work on the user's own laptop: it
// runs before each shell command, so it loads only what it needs. `switch approve`, `deny`,
// `revoke` and `rotate` manage credentials (the brain's `pairings` source lists them).
import { existsSync } from "node:fs"
import path from "node:path"

// Compiled, this binary is bun too (BUN_BE_BUN), and running an extension's entry that way makes
// Bun's shared node shim, /tmp/bun-node-<uid>-<Bun's revision>/{bun,node}, links to it. Every bun of
// the same revision then puts that folder first on its scripts' PATH, so their `bun run` found this
// binary as `switch` ("Unknown command run") and a deploy's checks failed whenever an extension had
// started since (Dec 8, d8190f27). Called by one of those names, it's the bun it stands for.
if (
  (Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:/~BUN/")) &&
  process.env.BUN_BE_BUN === undefined &&
  ["bun", "node", "bunx"].includes(path.basename(process.argv0).replace(/\.exe$/u, ""))
) {
  const name = path.basename(process.argv0).replace(/\.exe$/u, "")
  const child = Bun.spawnSync(
    [process.execPath, ...(name === "bunx" ? ["x"] : []), ...process.argv.slice(2)],
    {
      env: { ...process.env, BUN_BE_BUN: "1" },
      stdio: ["inherit", "inherit", "inherit"],
    },
  )
  process.exit(child.exitCode ?? 1)
}

// Windows names it Path; every child's environment here is built with PATH. Its variables are one
// whatever their case, so this renames it.
if (process.platform === "win32" && process.env.PATH !== undefined) {
  const value = process.env.PATH
  delete process.env.PATH
  process.env.PATH = value
}

// Started from a bare shell (ssh, cron, by hand), PATH lacks the user's and Homebrew's bins, which
// its service sets: an extension's `python3` was then macOS's 3.9 and `uv` was missing (Dec 8, a
// host run over ssh with no console session). It adds them itself: user bins first, system last.
if (process.platform !== "win32") {
  const home = process.env.HOME ?? ""
  const have = (process.env.PATH ?? "").split(":").filter(Boolean)
  const first = [`${home}/.local/bin`, `${home}/.bun/bin`, "/opt/homebrew/bin", "/usr/local/bin"]
  const last = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  const missing = (dirs: readonly string[]) =>
    dirs.filter((d) => !have.includes(d) && existsSync(d))
  process.env.PATH = [...missing(first), ...have, ...missing(last)].join(":")
}

// Filesystem-loaded SDK workers travel with the release and every installed host bundle.
if (process.env.SWITCH_PROVIDER_RUNTIME === undefined) {
  const beside = path.join(path.dirname(process.execPath), "provider-runtime")
  const resources = path.join(path.dirname(process.execPath), "..", "Resources", "provider-runtime")
  const directories = await Promise.all(
    [beside, resources].map(async (directory) =>
      (await Bun.file(path.join(directory, "cursor-worker.mjs")).exists()) ? directory : null,
    ),
  )
  const directory = directories.find((value) => value !== null)
  if (directory !== undefined) {
    process.env.SWITCH_PROVIDER_RUNTIME = directory
  }
}

const command = process.argv.at(2)

if (command === "event") {
  const { event } = await import("./event.ts")
  await event(process.argv.slice(3))
} else if (command === "error") {
  const { errorCli } = await import("./error-cli.ts")
  await errorCli(process.argv.slice(3))
} else if (command === "light") {
  const { light } = await import("./light-mesh.ts")
  await light(process.argv.slice(3))
} else if (command === "checkpoint") {
  const { checkpointing } = await import("@switch/brain")
  const brain = process.argv.at(3)
  if (brain === undefined) {
    process.stderr.write("switch checkpoint <brain>\n")
    process.exit(2)
  }
  await checkpointing(brain, Bun.stdin.stream())
} else if (command === "measure") {
  const { measure } = await import("./measure.ts")
  measure(process.argv.slice(3))
} else if (command === "plot") {
  const { plot } = await import("@switch/gateway/plot-draw")
  await plot()
} else if (command === "guard") {
  const { guard } = await import("./guard.ts")
  await guard()
} else {
  const { run } = await import("./daemon.ts")
  run(command)
}
