// `switch error <surface> <message> [stack file]`: a failure from a script on the core's machine, a
// deploy's, through the core's POST /errors (errors.ts). SWITCH_TEST_ERROR=1 marks a deliberate one.
import { lastLines } from "@switch/brain"

import { postRetrying } from "./post-retry.ts"

export const errorCli = async (args: readonly string[]) => {
  const [surface, message, stackFile] = args
  if (surface === undefined || message === undefined) {
    process.stderr.write("switch error <surface> <message> [stack file]\n")
    process.exitCode = 2
    return
  }
  const core = process.env.SWITCH_URL ?? process.env.SWITCH_CORE ?? "http://127.0.0.1:4871"
  // A file is a log: its last lines are what led up to it.
  const stack = stackFile === undefined ? "" : lastLines(stackFile)
  // A core restarting (a deploy's swap) is waited through (post-retry.ts).
  const res = await postRetrying(new URL("/errors", core), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      surface,
      message,
      stack,
      ...(process.env.SWITCH_TEST_ERROR === "1" && { test: true }),
    }),
  })
  if (res instanceof Error || !res.ok) {
    process.stderr.write(`switch error: ${res instanceof Error ? res.message : await res.text()}\n`)
    process.exitCode = 1
  }
}
