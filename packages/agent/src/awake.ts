// A Mac that idle-sleeps (a laptop on battery) drops its link to the core mid-turn, and the turn is
// cut. While turns run on it, its host holds it awake: `caffeinate -i` (PreventUserIdleSystemSleep)
// tied to the host's pid with `-w`, so the hold can't outlive the host. Elsewhere it does nothing.

/** What holds the machine awake until it's let go. */
export interface Hold {
  readonly release: () => void
}

/**
 * Starts a hold: on macOS, a `caffeinate -i -w <pid>`; null where nothing idle-sleeps it. With
 * `lingerS`, the hold outlives the process by that long, in a process group of its own, so a host
 * swapped for a new release (a few seconds without one) doesn't let an idle Mac fall asleep then.
 * With `system`, it also holds off system sleep (`-s`, PreventSystemSleep, honored on AC power):
 * `-i` alone lets a Mac in a maintenance wake (a dark wake) go back to sleep in seconds.
 */
export const caffeinate = (pid: number, lingerS = 0, system = false): Hold | null => {
  if (process.platform !== "darwin") {
    return null
  }
  const flags = system ? ["-s", "-i"] : ["-i"]
  const hold = ["/usr/bin/caffeinate", ...flags, "-w", String(pid)]
  const p = Bun.spawn(
    lingerS > 0
      ? [
          "/bin/sh",
          "-c",
          `${hold.join(" ")}; exec /usr/bin/caffeinate ${flags.join(" ")} -t ${lingerS}`,
        ]
      : hold,
    { stdio: ["ignore", "ignore", "ignore"], detached: lingerS > 0 },
  )
  if (lingerS > 0) {
    p.unref()
  }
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
