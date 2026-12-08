// On a Mac whose config provides `no-builds` (where the deploy builds), an agent's cargo builds are
// refused, both in the turn's command line (the guard hook) and from a script (the `cargo`
// stand-in), but only for a process carrying the agent's mark (SWITCH_WORK): the deploy's lanes,
// which carry none, build as ever.
import { afterAll, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { guardOf } from "./guard.ts"

const dir = mkdtempSync(path.join(tmpdir(), "no-builds-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

// The real cargo, as a fake that notes its call in `ran`.
const fakes = path.join(dir, "fakes")
const ran = path.join(dir, "ran")
mkdirSync(fakes)
writeFileSync(path.join(fakes, "cargo"), `#!/bin/sh\necho "cargo $*" >> "${ran}"\n`, {
  mode: 0o755,
})

const run = (bin: string, argv: readonly string[], env: Record<string, string> = {}) => {
  rmSync(ran, { force: true })
  const out = Bun.spawnSync([...argv], {
    env: { PATH: `${bin}:${fakes}:/usr/bin:/bin`, HOME: dir, ...env },
  })
  return { code: out.exitCode, stderr: out.stderr.toString(), ran: Bun.file(ran).size > 0 }
}

const mark = { SWITCH_WORK: "task-test" }

test("an agent's cargo build is refused where builds are kept off, even from a script", () => {
  const guard = guardOf(path.join(dir, "host"), ["always-on", "no-builds"], "darwin")
  const bin = guard?.bin ?? ""
  expect(existsSync(path.join(bin, "cargo"))).toBe(true)
  expect(guard?.hook).toContain("--no-builds")

  for (const argv of [
    ["cargo", "build"],
    ["cargo", "+nightly", "test", "-p", "x"],
    ["cargo", "--manifest-path", "a/Cargo.toml", "clippy"],
    ["sh", "-c", "cd /tmp && cargo check --all"],
  ]) {
    const r = run(bin, argv, mark)
    expect({ argv, code: r.code, ran: r.ran }).toEqual({ argv, code: 126, ran: false })
    expect(r.stderr).toContain("Land the change and let the deploy build it")
  }
  // What doesn't compile, and the user's asking, run.
  for (const argv of [
    ["cargo", "fmt"],
    ["cargo", "--version"],
    ["cargo", "build", "--help"],
  ]) {
    expect({ argv, ...run(bin, argv, mark) }).toMatchObject({ argv, code: 0, ran: true })
  }
  expect(
    run(bin, ["cargo", "build"], { ...mark, PERSON_ASKED: "build it here, Dec 3" }),
  ).toMatchObject({
    code: 0,
    ran: true,
  })
})

test("the deploy's lanes, which carry no mark, build as ever", () => {
  const bin = guardOf(path.join(dir, "host"), ["always-on", "no-builds"], "darwin")?.bin ?? ""
  for (const argv of [
    ["cargo", "build", "--release"],
    ["cargo", "test"],
  ]) {
    expect({ argv, ...run(bin, argv) }).toMatchObject({ argv, code: 0, ran: true })
  }
})

test("a Mac that doesn't provide no-builds refuses no cargo build", () => {
  const guard = guardOf(path.join(dir, "host"), ["always-on"], "darwin")
  // Its cargo stand-in only holds a release build back while a simulator is up (sim-gate.ts).
  expect(readFileSync(path.join(guard?.bin ?? "", "cargo"), "utf-8")).not.toContain("SWITCH_WORK")
  // Its hook only refuses deletes of what must stay (wipe-guard.test.ts).
  expect(guard?.hook).toContain("--wipes")
  expect(guard?.hook).not.toContain("--no-builds")
})

const main = path.join(import.meta.dir, "main.ts")
const hook = (command: string, env: Record<string, string>) => {
  const out = Bun.spawnSync([process.execPath, main, "guard", "--no-builds", "elsewhere"], {
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir })),
    env: { PATH: "/usr/bin:/bin", HOME: dir, ...env },
  })
  const said = out.stdout.toString()
  return said === ""
    ? null
    : (/"permissionDecisionReason":"(?<why>[^"]*)/u.exec(said)?.groups?.why ?? said)
}

test("the hook refuses an agent's cargo build in the turn's command line, by any path", () => {
  for (const command of [
    "cargo build",
    "cd apps/desktop && ~/.cargo/bin/cargo build 2>&1 | tail -40",
    "CARGO_TARGET_DIR=/tmp/t nice cargo clippy -p x",
    "sh -c 'cargo test autolink'",
  ]) {
    expect({ command, why: hook(command, mark)?.slice(0, 9) }).toEqual({
      command,
      why: "Refused: ",
    })
  }
  for (const command of [
    "cargo fmt",
    "git status",
    "bun run check",
    "PERSON_ASKED='build it here, Dec 3' cargo build",
  ]) {
    expect({ command, why: hook(command, mark) }).toEqual({ command, why: null })
  }
  // Without the agent's mark (the deploy's lanes, a person's own shell), nothing is refused.
  expect(hook("cargo build --release", {})).toBeNull()
  // Nine cold starts of the core: on the core's machine during a deploy, past bun's 5 s.
}, 60_000)
