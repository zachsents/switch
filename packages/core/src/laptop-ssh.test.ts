// What an agent runs over ssh on the user's laptop (a machine providing `personal`) is refused as
// it would be there: on Dec 10 a task on another Mac built the desktop app over ssh on the laptop
// for an hour, the laptop's own guard never seeing it. Only for the agent's processes
// (SWITCH_WORK); what isn't heavy, and other machines, run as ever.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { sshHeavy } from "switch-ext-kit"

import { guardHook } from "./guard.ts"

const dir = mkdtempSync(path.join(tmpdir(), "laptop-ssh-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const laptops = ["their-laptop"]

test("heavy work over ssh on a laptop is found, by any way ssh is given it", () => {
  for (const command of [
    "ssh their-laptop 'cd ~/x/apps/desktop && cargo build --features shot'",
    "ssh -o ConnectTimeout=5 -p 22 me@their-laptop.tail.ts.net cargo test -p x",
    "ssh their-laptop 'export PATH=$HOME/.cargo/bin:$PATH && nohup nice -n 15 cargo build > b.log 2>&1 &'",
    "timeout 60 ssh -qt their-laptop sh -c 'xcodebuild -scheme App build'",
    "ssh their-laptop 'ffmpeg -i a.mov b.mp4'",
    "ssh their-laptop bash -s <<'EOF'\ncd x\ncargo clippy\nEOF",
    "cd /tmp && sh -c \"ssh their-laptop 'xcrun simctl boot X'\"",
  ]) {
    expect({
      command,
      found: sshHeavy(command, laptops, { home: dir })?.endsWith("over ssh on their-laptop"),
    }).toEqual({
      command,
      found: true,
    })
  }
  for (const command of [
    "ssh their-laptop 'cargo --version; git status'",
    "ssh their-laptop 'xcrun simctl list devices'",
    "ssh build-box 'cargo build --release'",
    "cargo build",
    "rsync -a ./ their-laptop:x/",
    "PERSON_ASKED='build it on my laptop, Dec 11' ssh their-laptop cargo build",
  ]) {
    expect({ command, found: sshHeavy(command, laptops, { home: dir }) }).toEqual({
      command,
      found: null,
    })
  }
})

const main = path.join(import.meta.dir, "main.ts")
// The hook as a machine that isn't a laptop runs it, told of the laptops.
const hook = (mode: string, command: string, env: Record<string, string>) => {
  const { command: line } = guardHook(`x guard ${mode}`, ["build-box"], laptops).hooks[0] ?? {
    command: "",
  }
  const args = line
    .split(" ")
    .slice(1)
    .map((a) => a.replace(/^'(?<in>.*)'$/u, "$<in>"))
  const out = Bun.spawnSync([process.execPath, main, ...args], {
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir })),
    env: { PATH: "/usr/bin:/bin", HOME: dir, ...env },
  })
  const said = out.stdout.toString()
  return said === ""
    ? null
    : (/"permissionDecisionReason":"(?<why>[^"]*)/u.exec(said)?.groups?.why ?? said)
}

const mark = { SWITCH_WORK: "task-test" }

test("the hook refuses an agent's heavy work over ssh on a laptop, from any machine", () => {
  const build = "ssh their-laptop 'cd x && cargo build'"
  for (const mode of ["--wipes", "--no-builds"]) {
    const why = hook(mode, build, mark)
    expect(why).toContain("over ssh on their-laptop")
    expect(why).toContain("build-box")
    expect(hook(mode, "ssh their-laptop 'cargo --version'", mark)).toBeNull()
  }
  // Without the agent's mark (the user's own shell), nothing is refused.
  expect(hook("--wipes", build, {})).toBeNull()
  // On a machine with builds allowed, its own build still runs.
  expect(hook("--wipes", "cargo build", mark)).toBeNull()
}, 60_000)
