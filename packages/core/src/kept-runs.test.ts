import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { keptRuns, startOf } from "./kept-runs"
import type { KeptRun } from "./kept-runs"

/** An MCP server's shape at its simplest: each line in, a line back. */
const ECHO = 'for await (const line of console) { process.stdout.write("got:" + line + "\\n") }\n'

const reply = async (k: KeptRun, line: string) => {
  const reader = k.proc.stdout.getReader()
  k.proc.write(`${line}\n`)
  const { value } = await reader.read()
  reader.releaseLock()
  return new TextDecoder().decode(value)
}

const gone = async (pid: number, started: string, ms: number): Promise<boolean> =>
  await (startOf(pid) !== started ||
    (ms > 0 && (await Bun.sleep(100), gone(pid, started, ms - 100))))

test.skipIf(process.platform !== "darwin")(
  "a run outlives its host's swap, and the next host takes it up as it is",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kept-runs-"))
    const script = path.join(root, "echo.ts")
    writeFileSync(script, ECHO)
    const spec = '{"name":"echo"}'
    let pid = 0
    let started = ""
    try {
      const first = keptRuns(root, { session: "s", host: "first" })
      const k = first.start("echo", [process.execPath, script], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        urgent: true,
        log: path.join(root, "log"),
        run: 7,
        spec,
        commit: "abc",
      })
      ;({ pid, started } = k.record)
      expect(await reply(k, "one")).toBe("got:one\n")
      // Out of the host's process group, which launchd ends with the host.
      expect(
        Number(Bun.spawnSync(["ps", "-o", "pgid=", "-p", String(pid)]).stdout.toString()),
      ).toBe(pid)

      // In the host's process records too: a host from before kept runs stops it as left behind.
      expect(existsSync(path.join(root, "procs", `${pid}.json`))).toBe(true)
      first.follows("echo", 7, ["texts.message"])

      // The host leaves for a swap: its run goes on.
      first.leave()
      let stopped = false
      await first.release("echo", k, async () => {
        stopped = true
        await k.proc.exited
      })
      expect(stopped).toBe(false)
      expect(startOf(pid)).toBe(started)

      // The next host: another spec isn't taken up; the same one is, its run and commit kept.
      const next = keptRuns(root, { session: "s", host: "next" })
      expect(next.claim("echo", '{"name":"other"}')).toBeNull()
      const taken = next.claim("echo", spec)
      expect(taken?.record.run).toBe(7)
      expect(taken?.record.commit).toBe("abc")
      // What it follows, for the core's next session.
      expect(taken?.record.follows).toEqual(["texts.message"])
      if (taken === null) {
        return
      }
      expect(taken.proc.pid).toBe(pid)
      expect(await reply(taken, "two")).toBe("got:two\n")
      expect(next.sweep()).toBe(0)

      // Stopped by this host (not leaving): it ends, and its record and pipes go.
      await next.release("echo", taken, async () => {
        taken.proc.end()
        await taken.proc.exited
      })
      expect(await gone(pid, started, 5000)).toBe(true)
      expect(existsSync(path.join(root, "kept", "echo.json"))).toBe(false)
      expect(existsSync(path.join(root, "kept", "echo.7.in"))).toBe(false)
      expect(existsSync(path.join(root, "procs", `${pid}.json`))).toBe(false)
    } finally {
      if (pid > 0 && startOf(pid) === started) {
        process.kill(pid, "SIGKILL")
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "a run left from another login session, or not wanted again, is stopped",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kept-runs-"))
    const script = path.join(root, "echo.ts")
    writeFileSync(script, ECHO)
    const runs: { pid: number; started: string }[] = []
    try {
      const first = keptRuns(root, { session: "s", host: "first" })
      for (const name of ["a", "b"]) {
        const k = first.start(name, [process.execPath, script], {
          cwd: root,
          env: { PATH: "/usr/bin:/bin" },
          urgent: true,
          log: path.join(root, "log"),
          run: 1,
          spec: name,
          commit: "",
        })
        runs.push(k.record)
      }
      first.leave()

      // Another login session: none is taken up, each is stopped.
      const other = keptRuns(root, { session: "t", host: "other" })
      expect(other.claim("a", "a")).toBeNull()
      const [a, b] = runs
      expect(a && (await gone(a.pid, a.started, 5000))).toBe(true)
      expect(b && (await gone(b.pid, b.started, 5000))).toBe(true)

      // Not wanted again: swept.
      const k = keptRuns(root, { session: "s", host: "first" }).start(
        "c",
        [process.execPath, script],
        {
          cwd: root,
          env: { PATH: "/usr/bin:/bin" },
          urgent: true,
          log: path.join(root, "log"),
          run: 2,
          spec: "c",
          commit: "",
        },
      )
      runs.push(k.record)
      expect(keptRuns(root, { session: "s", host: "later" }).sweep()).toBe(1)
      expect(await gone(k.record.pid, k.record.started, 5000)).toBe(true)
    } finally {
      for (const r of runs) {
        if (startOf(r.pid) === r.started) {
          process.kill(r.pid, "SIGKILL")
        }
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
)
