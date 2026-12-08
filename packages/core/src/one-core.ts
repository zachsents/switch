// One core per brain. A core's start recovers what the run before it left: turns the record shows
// running are cut, and carry on. A second core started on a live brain (a bare `switch` run by
// hand beside it) does that to turns still running in the first, before its port turns out taken,
// and a turn cut that way and then paused for an update was never carried on. So the core holds an
// exclusive lock beside its brain for as long as it runs; the kernel lets it go when it exits.
import { holdFile } from "@switch/agent/windows"
import { dlopen, FFIType } from "bun:ffi"
import { openSync } from "node:fs"
import { platform } from "node:os"
import { Effect } from "effect"

/** flock's LOCK_EX | LOCK_NB, the same on Linux and macOS: exclusive, without blocking. */
const LOCK_NOW = 6
/** A swap stops the old core before it starts the new one; its exit may lag a moment behind. */
const WAIT_MS = 30_000
const EVERY_MS = 250

/**
 * Holds the brain's core lock until the process exits, waiting a while for a core that's stopping;
 * fails while another core runs on it. Its file is opened close-on-exec, so nothing the core starts
 * keeps it.
 */
export const holdBrain = (brain: string) =>
  platform() === "win32" ? holdOnWindows(brain) : holdOnUnix(brain)

/** On Windows, the lock file opened shared with no one: the kernel closes it as the core ends. */
const holdOnWindows = (brain: string) =>
  Effect.gen(function* holding() {
    const until = Date.now() + WAIT_MS
    let held = holdFile(`${brain}-core.lock`)
    // A lock has no wait to listen on but a blocking call, which would hold the thread: a bounded retry.
    while (!held && Date.now() <= until) {
      yield* Effect.sleep(EVERY_MS)
      held = holdFile(`${brain}-core.lock`)
    }
    if (!held) {
      yield* Effect.die(new Error(`Another core runs on ${brain}`))
    }
  })

const holdOnUnix = (brain: string) =>
  Effect.gen(function* holding() {
    const libc = dlopen(platform() === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    })
    const fd = openSync(`${brain}-core.lock`, "a", 0o600)
    const until = Date.now() + WAIT_MS
    let held = libc.symbols.flock(fd, LOCK_NOW) === 0
    // A blocking flock would hold the thread: a retry bounded by WAIT_MS instead.
    while (!held && Date.now() <= until) {
      yield* Effect.sleep(EVERY_MS)
      held = libc.symbols.flock(fd, LOCK_NOW) === 0
    }
    if (!held) {
      yield* Effect.die(new Error(`Another core runs on ${brain}`))
    }
  })
