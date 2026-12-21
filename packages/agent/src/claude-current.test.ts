// Dec 21: Opus 5.6 was out and a machine's `opus` still ran 5.5. Its Claude Code was Dec 7's: under
// `claude -p` it never looks for an update. Each host updates it now, and a turn running through one
// keeps the program it started.
import { afterAll, beforeEach, expect, test } from "bun:test"
import { Effect } from "effect"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { keepClaudeCurrent, updateClaude } from "./claude-current.ts"

const root = mkdtempSync(path.join(tmpdir(), "claude-current-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

let home = ""
let state = ""
let env: Record<string, string> = {}
const versions = () => path.join(home, ".local/share/claude/versions")
const launcher = () => path.join(home, ".local/bin/claude")

/** A stand-in laid out as the native installer lays it out: `update` adds 2 and moves the link. */
const program = (version: string, update = "") => `#!/bin/sh
case "$1" in
  --version) echo "${version} (Claude Code)" ;;
  update) env > "${home}/updated-with"; ${update || ":"} ;;
  turn) echo started; read -r _; echo "ran ${version} from $0" ;;
esac
`
const put = (file: string, text: string) => {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  chmodSync(file, 0o755)
}

beforeEach(() => {
  home = mkdtempSync(path.join(root, "home-"))
  state = path.join(home, ".switch")
  mkdirSync(path.join(state, "host"), { recursive: true })
  mkdirSync(path.join(home, ".local/bin"), { recursive: true })
  env = { HOME: home, PATH: `${path.join(home, ".local/bin")}:/usr/bin:/bin` }
  put(path.join(versions(), "next"), program("2.0.0"))
  put(
    path.join(versions(), "1.0.0"),
    program(
      "1.0.0",
      `mv "${versions()}/next" "${versions()}/2.0.0" && ln -s "${versions()}/2.0.0" "${home}/l" && mv -f "${home}/l" "${launcher()}"`,
    ),
  )
  symlinkSync(path.join(versions(), "1.0.0"), launcher())
})

test("an old Claude Code is updated, and one that's current is left as it is", async () => {
  expect(await updateClaude(state, env)).toEqual({
    state: "updated",
    from: "1.0.0 (Claude Code)",
    version: "2.0.0 (Claude Code)",
  })
  expect(await updateClaude(state, env)).toEqual({
    state: "current",
    version: "2.0.0 (Claude Code)",
  })
})

const start = () =>
  Bun.spawn([launcher(), "turn"], { stdin: "pipe", stdout: "pipe", env: { PATH: "/usr/bin:/bin" } })
const said = async (reader: { read: () => Promise<{ value?: Uint8Array | undefined }> }) => {
  const { value } = await reader.read()
  return new TextDecoder().decode(value)
}

test("a turn running through an update ends on the program it started; the next starts the new", async () => {
  const turn = start()
  const reader = turn.stdout.getReader()
  expect(await said(reader)).toBe("started\n")
  await updateClaude(state, env)
  void turn.stdin.write("go\n")
  await turn.stdin.end()
  expect(await said(reader)).toContain("ran 1.0.0")
  expect(await turn.exited).toBe(0)
  expect(existsSync(path.join(versions(), "1.0.0"))).toBe(true)

  const next = start()
  void next.stdin.write("go\n")
  await next.stdin.end()
  expect(await new Response(next.stdout).text()).toContain("ran 2.0.0")
})

test("the update runs in the user's own Claude Code, not the account or session around it", async () => {
  await updateClaude(state, {
    ...env,
    CLAUDE_CONFIG_DIR: "/elsewhere",
    CLAUDE_CODE_X: "1",
    KEPT: "1",
  })
  const given = readFileSync(path.join(home, "updated-with"), "utf-8")
  expect(given).toContain("KEPT=1")
  expect(given).not.toContain("CLAUDE_CONFIG_DIR")
  expect(given).not.toContain("CLAUDE_CODE_X")
})

test("updates the user turned off, npm's install and a machine without Claude Code are left alone", async () => {
  expect(await updateClaude(state, { ...env, DISABLE_AUTOUPDATER: "1" })).toEqual({
    state: "skipped",
    why: "off",
  })
  put(path.join(home, ".claude/settings.json"), `{"env":{"DISABLE_UPDATES":"1"}}`)
  expect(await updateClaude(state, env)).toEqual({ state: "skipped", why: "off" })
  rmSync(path.join(home, ".claude"), { recursive: true })

  const npm = path.join(home, "npm/bin/claude")
  put(npm, program("1.0.0"))
  expect(await updateClaude(state, { ...env, PATH: `${path.dirname(npm)}:/usr/bin:/bin` })).toEqual(
    {
      state: "skipped",
      why: "not native",
    },
  )
  expect(existsSync(path.join(home, "updated-with"))).toBe(false)
  expect(await updateClaude(state, { ...env, PATH: "/usr/bin:/bin" })).toEqual({
    state: "skipped",
    why: "missing",
  })
})

test("a failed update says why", async () => {
  put(path.join(versions(), "1.0.0"), program("1.0.0", "echo no network >&2; exit 1"))
  const why = await updateClaude(state, env).catch(String)
  expect(why).toContain("update exited 1: no network")
})

/** Runs the keeper for `looks` looks, each working or not by `works`; what it reported. */
const keep = async (looks: number, works: (n: number) => boolean) => {
  const reports: string[] = []
  const over = Promise.withResolvers<never>()
  let n = 0
  const keeper = keepClaudeCurrent(state, {
    first: 1,
    every: 1,
    retry: 1,
    update: async () => {
      n += 1
      if (n > looks) {
        over.reject(new Error("over"))
        return await over.promise
      }
      return works(n)
        ? await Promise.resolve({ state: "current", version: "1" })
        : await Promise.reject(new Error("no network"))
    },
    report: (r) => {
      reports.push(r.message)
    },
  })
  const ended = Effect.promise(async () => {
    await over.promise.catch(() => null)
  })
  await Effect.runPromise(Effect.raceFirst(keeper, ended))
  return reports
}

test("the keeper looks again after a failure, and reports only a day without a look that worked", async () => {
  expect(await keep(5, () => false)).toEqual([])
  const old = new Date(Date.now() - 25 * 60 * 60_000)
  const file = path.join(state, "host/claude-current")
  utimesSync(file, old, old)
  // A laptop back from days asleep: two looks fail before its network is up.
  expect(await keep(4, (n) => n > 2)).toEqual([])
  utimesSync(file, old, old)
  expect(await keep(8, () => false)).toEqual(["Claude Code didn't update for a day"])
})
