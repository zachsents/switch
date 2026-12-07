// publish.sh against a local "public" repository: it moves forward, and never back to an older ref.
import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = mkdtempSync(path.join(tmpdir(), "publish-test-"))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const run = (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
  const r = spawnSync(cmd[0] ?? "", cmd.slice(1), {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...env },
  })
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}`.trim() }
}

// A repository with scripts/publish.sh, a public bare repository, a denylist and a stand-in gitleaks.
const setup = () => {
  const repo = path.join(root, "repo")
  const pub = path.join(root, "public.git")
  const bin = path.join(root, "bin")
  run(["mkdir", "-p", path.join(repo, "scripts"), bin], root)
  run(["git", "init", "-q", "-b", "main", repo], root)
  run(["git", "init", "-q", "--bare", "-b", "main", pub], root)
  run(["cp", path.join(import.meta.dir, "publish.sh"), path.join(repo, "scripts/publish.sh")], root)
  writeFileSync(path.join(bin, "gitleaks"), "#!/bin/sh\nexit 0\n")
  chmodSync(path.join(bin, "gitleaks"), 0o755)
  writeFileSync(path.join(root, "deny"), "nothing-matches-this-word\n")
  const env = {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    SWITCH_DENYLIST: path.join(root, "deny"),
    SWITCH_PUBLIC: pub,
  }
  const commit = (file: string) => {
    writeFileSync(path.join(repo, file), file)
    run(["git", "add", "-A"], repo, env)
    run(["git", "commit", "-q", "-m", file], repo, env)
    return run(["git", "rev-parse", "HEAD"], repo).out
  }
  const publish = (ref: string) => run(["sh", "scripts/publish.sh", ref], repo, env)
  const published = (file: string) =>
    run(["git", "--git-dir", pub, "cat-file", "-e", `main:${file}`], root).code === 0
  return { commit, publish, published }
}

test("publishes forward, and refuses an older ref that would roll the public tree back", () => {
  const { commit, publish, published } = setup()
  const older = commit("a.txt")
  expect(publish(older).code).toBe(0)
  commit("b.txt")
  expect(publish("main").code).toBe(0)
  expect(published("b.txt")).toBe(true)

  const back = publish(older)
  expect(back.code).not.toBe(0)
  expect(back.out).toContain("roll the public tree back")
  expect(published("b.txt")).toBe(true)

  commit("c.txt")
  expect(publish("main").code).toBe(0)
  expect(published("c.txt")).toBe(true)
})
