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

/** A run's job killed and unloaded, as a test that failed leaves it. */
const unload = (r: {
  readonly pid: number
  readonly started: string
  readonly job?: string | undefined
}) => {
  if (startOf(r.pid) === r.started) {
    process.kill(-r.pid, "SIGKILL")
  }
  if (r.job !== undefined) {
    Bun.spawnSync(["/bin/launchctl", "bootout", `gui/${process.getuid?.() ?? 0}/${r.job}`])
  }
}

const gone_ = async (pid: number, started: string, ms: number): Promise<boolean> =>
  await (startOf(pid) !== started ||
    (ms > 0 && (await Bun.sleep(100), gone_(pid, started, ms - 100))))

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
      expect(await gone_(pid, started, 5000)).toBe(true)
      expect(existsSync(path.join(root, "kept", "echo.json"))).toBe(false)
      expect(existsSync(path.join(root, "kept", "echo.7.in"))).toBe(false)
      expect(existsSync(path.join(root, "procs", `${pid}.json`))).toBe(false)
    } finally {
      if (pid > 0 && startOf(pid) === started) {
        process.kill(-pid, "SIGKILL")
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
    const runs: { pid: number; started: string; job?: string | undefined }[] = []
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
      expect(a && (await gone_(a.pid, a.started, 5000))).toBe(true)
      expect(b && (await gone_(b.pid, b.started, 5000))).toBe(true)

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
      expect(await gone_(k.record.pid, k.record.started, 5000)).toBe(true)
    } finally {
      for (const r of runs) {
        unload(r)
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "a run whose host's code is gone, or unsaid, isn't taken up: it's stopped and started again",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kept-runs-"))
    const script = path.join(root, "echo.ts")
    writeFileSync(script, ECHO)
    const runs: { pid: number; started: string; job?: string | undefined }[] = []
    // The host's code: "old" set aside on disk while "gone" was deleted.
    const onDisk = new Set(["new", "old"])
    const code = (id: string) => ({ id, present: (c: string) => onDisk.has(c) })
    const start = (host: ReturnType<typeof keptRuns>, name: string) => {
      const k = host.start(name, [process.execPath, script], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        urgent: true,
        log: path.join(root, "log"),
        run: 1,
        spec: name,
        commit: "",
      })
      runs.push(k.record)
      return k
    }
    try {
      const old = keptRuns(root, { session: "s", host: "old", code: code("old") })
      const kept = start(old, "kept")
      expect(kept.record.code).toBe("old")
      const gone = keptRuns(root, { session: "s", host: "gone", code: code("gone") })
      const stale = start(gone, "stale")
      // From before runs said their host's code.
      const unsaid = start(keptRuns(root, { session: "s", host: "before" }), "unsaid")
      expect(unsaid.record.code).toBeUndefined()
      old.leave()
      gone.leave()

      const next = keptRuns(root, { session: "s", host: "next", code: code("new") })
      expect(next.inUse()).toEqual(new Set(["old", "gone"]))
      expect(next.claim("stale", "stale")).toBeNull()
      expect(next.claim("unsaid", "unsaid")).toBeNull()
      const taken = next.claim("kept", "kept")
      expect(taken?.record.pid).toBe(kept.record.pid)
      expect(taken?.record.code).toBe("old")
      // The two not taken up are this host's to stop, then start again on its own code.
      expect(next.sweep()).toBe(2)
      expect(await gone_(stale.record.pid, stale.record.started, 5000)).toBe(true)
      expect(await gone_(unsaid.record.pid, unsaid.record.started, 5000)).toBe(true)
      expect(start(next, "stale").record.code).toBe("new")
      // What's set aside that a run still runs from: "gone" no more.
      expect(next.inUse()).toEqual(new Set(["old", "new"]))
    } finally {
      for (const r of runs) {
        unload(r)
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
)

test.skipIf(process.platform !== "darwin")(
  "a run is a launchd job of its own: what it starts is its responsibility, not its host's",
  async () => {
    // macOS judges a process's privacy (Local Network, Full Disk Access) by the one responsible for
    // it. A run the host spawned was the host's, so once the host left for a swap its children's
    // camera connections were refused ("No route to host", Dec 12).
    const { dlopen, FFIType } = await import("bun:ffi")
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      responsibility_get_pid_responsible_for_pid: { args: [FFIType.i32], returns: FFIType.i32 },
    })
    const responsible = (pid: number) => lib.symbols.responsibility_get_pid_responsible_for_pid(pid)
    const root = mkdtempSync(path.join(tmpdir(), "kept-runs-"))
    const script = path.join(root, "parent.ts")
    // A run that starts a child, as the printers extension starts ffmpeg.
    writeFileSync(script, `Bun.spawn(["/bin/sleep", "30"])\n${ECHO}`)
    let pid = 0
    let started = ""
    try {
      const host = keptRuns(root, { session: "s", host: "host" })
      const k = host.start("parent", [process.execPath, script], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        urgent: true,
        log: path.join(root, "log"),
        run: 1,
        spec: "parent",
        commit: "",
      })
      ;({ pid, started } = k.record)
      expect(await reply(k, "up")).toBe("got:up\n")
      expect(responsible(pid)).toBe(pid)
      expect(responsible(pid)).not.toBe(responsible(process.pid))
      // Every process of the run, the child it started too.
      const group = Bun.spawnSync(["/usr/bin/pgrep", "-g", String(pid)])
        .stdout.toString()
        .trim()
        .split("\n")
        .map(Number)
      expect(group.length).toBeGreaterThanOrEqual(3)
      for (const p of group) {
        expect(responsible(p)).toBe(pid)
      }
      await host.release("parent", k, async () => {
        k.proc.end()
        await k.proc.exited
      })
      expect(await gone_(pid, started, 5000)).toBe(true)
    } finally {
      if (pid > 0 && startOf(pid) === started) {
        process.kill(-pid, "SIGKILL")
      }
      rmSync(root, { recursive: true, force: true })
    }
  },
)
