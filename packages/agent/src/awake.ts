import { spawn } from "node:child_process"

// A Mac that idle-sleeps (a laptop on battery) drops its link to the core mid-turn, and the turn is
// cut. While turns run on it, its host holds it awake: `caffeinate -i` (PreventUserIdleSystemSleep)
// tied to the host's pid with `-w`, so the hold can't outlive the host. Elsewhere it does nothing.

/** What holds the machine awake until it's let go. */
export interface Hold {
  readonly release: () => void
}

/** Starts a hold: on macOS, a `caffeinate -i -w <pid>`; null where nothing idle-sleeps it. */
export const caffeinate = (pid: number): Hold | null => {
  if (process.platform !== "darwin") {
    return null
  }
  const p = Bun.spawn(["/usr/bin/caffeinate", "-i", "-w", String(pid)], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  return {
    release: () => {
      p.kill("SIGTERM")
    },
  }
}

/**
 * The machine kept awake while `on`: one hold however often it's said, let go once it's off.
 * `start` makes the hold (`caffeinate` for this process unless given).
 */
export const keepAwake = (start: () => Hold | null = () => caffeinate(process.pid)) => {
  let held: Hold | null = null
  let on = false
  return {
    set: (next: boolean) => {
      if (next === on) {
        return
      }
      on = next
      if (next) {
        held = start()
      } else {
        held?.release()
        held = null
      }
    },
    get on() {
      return on
    },
  }
}

/** How long a steady Mac stays held after its host exits: launchd starting the next one, a deploy's swap. */
export const BRIDGE_S = 90

/**
 * A desktop Mac (no battery) that runs a host is there to be reached: it's held out of sleep while
 * the host runs and for BRIDGE_S after it exits, so the gap as launchd starts the next host (a
 * deploy's swap) never lets it idle-sleep. `-s` too, as a Mac in a dark wake honors only that:
 * `-i` alone let one that slept stay asleep, waking only for seconds (Dec 8). The hold runs in a
 * session of its own, so launchd's sweep of the exiting host's process group spares it. Null where
 * nothing sleeps it (not macOS).
 */
export const holdSteady = (pid: number): Hold | null => {
  if (process.platform !== "darwin") {
    return null
  }
  const p = spawn(
    "/usr/bin/caffeinate",
    [
      "-s",
      "-i",
      "/bin/sh",
      "-c",
      `while kill -0 "$1" 2>/dev/null; do sleep 2; done; sleep ${BRIDGE_S}`,
      "hold",
      String(pid),
    ],
    { detached: true, stdio: "ignore" },
  )
  p.unref()
  return {
    release: () => {
      if (p.pid !== undefined) {
        try {
          process.kill(-p.pid, "SIGTERM")
        } catch {
          // Already gone.
        }
      }
    },
  }
}
