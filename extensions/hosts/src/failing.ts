// What the heartbeat says is failing, led by what failed and which job: Dec 11 it said only
// "job ends: " and a Python's full path, cut off before what went wrong.

/** Each path cut to its last part, its file's or program's name. */
export const shortPaths = (s: string) =>
  s.replaceAll(/~?\/[^\s'":]*\/(?<name>[^\s'":/]+)/gu, "$<name>")

/** Why a job's end can't be followed (its watcher's last words), by the job's name. */
export const unfollowedWhy = (name: string, why: string) => {
  const last = why.trim().split("\n").at(-1) ?? ""
  return `job ${name}: can't follow its end: ${shortPaths(last)}`.slice(0, 160)
}
