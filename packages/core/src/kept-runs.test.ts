// What a run writes is read on when what reads it is ended. On Dec 21 an agent's `pkill -x cat` on a
// Mac ended the `cat` its host read each extension through, all 21 at once: nothing took their place,
// and no extension there was heard until its missed pings restarted it, four minutes on.
//
// And a run goes on when the host that started it ends for a swap, though an extension's process ends
// once its stdin closes (the kit's `serveStdio`): every one on a Mac would start again with each deploy.
import { afterEach, expect, test } from "bun:test"
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { keptRuns, reading } from "./kept-runs.ts"
import { waiting } from "./pipes-seen.ts"

const undo: (() => void)[] = []
afterEach(() => {
  for (const f of undo.splice(0).toReversed()) {
    f()
  }
})

/** A run's output pipe, held both ways as a run holds its own, and what a host hears of it. */
const run = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "kept-runs-"))
  undo.push(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const pipe = path.join(dir, "ext.7.out")
  expect(Bun.spawnSync(["mkfifo", "-m", "600", pipe]).exitCode).toBe(0)
  const held = openSync(pipe, constants.O_RDWR)
  undo.push(() => {
    closeSync(held)
  })
  const cut: string[] = []
  const output = reading(pipe, (by) => {
    cut.push(by)
  })
  undo.push(output.stop)
  const chunks = output.stdout.getReader()
  return {
    pipe,
    output,
    cut,
    write: (text: string) => writeSync(held, text),
    /** The next it hears, "" once there's no more to hear. */
    heard: async () => {
      const { value } = await chunks.read()
      return new TextDecoder().decode(value)
    },
  }
}

/** This process's readers of a pipe. */
const readersOf = (pipe: string) =>
  Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="])
    .stdout.toString()
    .split("\n")
    .map((line) => /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<args>.*)$/u.exec(line)?.groups)
    .filter((p) => p?.ppid === String(process.pid) && p.args === `/bin/cat ${pipe}`)
    .map((p) => Number(p?.pid))

/** Once a reader it had is gone. */
const gone = async (pipe: string, reader: number): Promise<void> => {
  if (readersOf(pipe).includes(reader)) {
    await Bun.sleep(10)
    await gone(pipe, reader)
  }
}

test.skipIf(process.platform === "win32")(
  "a run is heard on when what reads it is ended, with what it wrote meanwhile",
  async () => {
    const r = run()
    r.write("one\n")
    expect(await r.heard()).toBe("one\n")

    const [reader = 0, ...others] = readersOf(r.pipe)
    expect(others).toEqual([])
    process.kill(reader, "SIGTERM")
    const next = r.heard()
    await gone(r.pipe, reader)
    r.write("two\n")
    expect(await next).toBe("two\n")
    expect(r.cut).toEqual(["SIGTERM"])
    expect(readersOf(r.pipe)).not.toContain(reader)
  },
)

test.skipIf(process.platform === "win32")(
  "a host that stops reading takes nothing more: what a run writes next waits for the next host",
  async () => {
    const r = run()
    r.write("one\n")
    expect(await r.heard()).toBe("one\n")
    r.output.stop()
    expect(await r.heard()).toBe("")
    expect(readersOf(r.pipe)).toEqual([])
    r.write("two\n")
    expect(await waiting([r.pipe])).toEqual([4])
    expect(r.cut).toEqual([])
  },
)

/** A host in a process of its own, as each is: it starts the run, hears it, leaves it for a swap and ends. */
const LEAVING = `
import { keptRuns } from "./kept-runs.ts"

const [root] = process.argv.slice(1)
const kept = keptRuns(root, { session: null })
const run = kept.start("echo", ["/bin/cat"], {
  cwd: root, env: {}, urgent: false, log: root + "/log", run: 1, spec: "spec", commit: "", logFrom: 0,
})
run.proc.write("first\\n")
for await (const chunk of run.proc.stdout) {
  if (new TextDecoder().decode(chunk).includes("first")) break
}
kept.leave()
await kept.release("echo", run, [], async () => {})
process.exit(0)
`

// Runs outlive their host on a Mac alone. The run here is `cat`, which ends as its stdin does: Bun on a
// Mac doesn't see a named pipe's end, so an extension would pass this whoever held its stdin.
test.skipIf(process.platform !== "darwin")(
  "a host's swap isn't the end of a run's stdin: the next host has the same process, still answering",
  async () => {
    const root = mkdtempSync(path.join(tmpdir(), "kept-swap-"))
    undo.push(() => {
      rmSync(root, { recursive: true, force: true })
    })
    const leaving = Bun.spawn([process.execPath, "-e", LEAVING, root], {
      cwd: import.meta.dir,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    })
    expect(await leaving.exited).toBe(0)
    // With no host at all: its stdin ended, it would be gone at once.
    await Bun.sleep(500)

    const next = keptRuns(root, { session: null })
    const taken = next.claim("echo", "spec")
    if (taken === null) {
      throw new Error("The run ended with its host")
    }
    try {
      taken.proc.write("next\n")
      let heard = ""
      for await (const chunk of taken.proc.stdout) {
        heard += new TextDecoder().decode(chunk)
        if (heard.includes("next")) {
          break
        }
      }
      expect(heard).toBe("next\n")
    } finally {
      await next.release("echo", taken, [], async () => {
        taken.proc.kill("SIGTERM")
        await taken.proc.exited
      })
    }
  },
  20_000,
)
