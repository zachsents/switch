import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import type { ToCore } from "./link.ts"
import { loginSession, makeScripts, runText } from "./script-host"

test.skipIf(process.platform === "win32")(
  "a script that sets its own PATH still reaches switch",
  () => {
    const dir = mkdtempSync(path.join(tmpdir(), "script-host-"))
    try {
      const cli = path.join(dir, "switch")
      writeFileSync(cli, '#!/bin/sh\necho "cli $*"\n', { mode: 0o755 })
      const run = path.join(dir, "run")
      writeFileSync(run, runText("export PATH=/usr/bin:/bin\nswitch event done '{}'"), {
        mode: 0o700,
      })
      const out = Bun.spawnSync(["/bin/sh", run], {
        env: { PATH: `${dir}:/usr/bin:/bin`, SWITCH_CLI: cli },
      })
      expect(out.exitCode).toBe(0)
      expect(out.stdout.toString()).toBe("cli event done {}\n")
      // Without SWITCH_CLI it falls back to the switch on PATH.
      writeFileSync(run, runText("switch event x"), { mode: 0o700 })
      const bare = Bun.spawnSync(["/bin/sh", run], { env: { PATH: `${dir}:/usr/bin:/bin` } })
      expect(bare.stdout.toString()).toBe("cli event x\n")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

test("a script with its own #! is left as it is", () => {
  expect(runText("#!/usr/bin/env python3\nprint(1)")).toBe("#!/usr/bin/env python3\nprint(1)")
})

/** Whether `pid` runs: a zombie isn't (a container's init may leave the host's runs unreaped). */
const alive = (pid: number) => {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim()
  return state !== "" && !state.startsWith("Z")
}

const scriptEnv = () => ({ PATH: "/usr/bin:/bin" })

/** Waits up to `ms` for `pid` to be gone. */
const gone = async (pid: number, ms: number): Promise<boolean> =>
  await (!alive(pid) || (ms > 0 && (await Bun.sleep(100), gone(pid, ms - 100))))

test.skipIf(process.platform === "win32")(
  "a run from another login session is started again in the host's own",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "script-host-"))
    // The host finds descendants by script id across the whole machine, even in other checkouts.
    const spec = { id: crypto.randomUUID(), gen: 1, name: "test", run: "sleep 60", env: {} }
    const started: number[] = []
    const emit = (m: ToCore) => {
      if (m.t === "script" && m.code === undefined) {
        started.push(m.pid)
      }
    }
    // A host in session `session`, in a process of its own, gone once it's settled: the pids it
    // reports.
    const hostIn = (session: string) =>
      Bun.spawnSync([
        process.execPath,
        "-e",
        `import { makeScripts } from ${JSON.stringify(path.join(import.meta.dir, "script-host.ts"))}
        const host = makeScripts({ root: ${JSON.stringify(root)}, env: () => ({ PATH: "/usr/bin:/bin" }),
          emit: (m) => { if (m.t === "script") console.log(m.pid) }, session: ${JSON.stringify(session)} })
        host.want([${JSON.stringify(spec)}])
        host.close()
        process.exit(0)`,
      ])
        .stdout.toString()
        .trim()
        .split("\n")
        .map(Number)
    let after: ReturnType<typeof makeScripts> | undefined
    try {
      const [first = 0] = hostIn("1")
      expect(alive(first)).toBe(true)
      // A host in the same session keeps it.
      expect([...new Set(hostIn("1"))]).toEqual([first])
      // One in another stops it, and starts it again once it's gone.
      after = makeScripts({ root, env: scriptEnv, emit, session: "2" })
      expect(await gone(first, 5000)).toBe(true)
      after.tick()
      const second = started.at(-1) ?? first
      expect(second).not.toBe(first)
      expect(alive(second)).toBe(true)
      expect(readFileSync(path.join(root, "scripts", spec.id, "session.1"), "utf-8")).toBe("2")
      // Retired, it stops (once the grace of the stop before it is up).
      after.want([])
      expect(await gone(second, 15_000)).toBe(true)
    } finally {
      after?.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
  30_000,
)

test.skipIf(process.platform !== "darwin")("this process's login session reads", () => {
  expect(loginSession()).toMatch(/^-?\d+$/u)
})
