// An extension from the release's repository follows a release that changes its folder (or the
// shared code it links to), and only then; each heartbeat its host relays carries its commit.
import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"

import { stampCommit } from "./host.ts"
import { followTo } from "./pack.ts"

const sh = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  })
  return p.stdout.toString().trim()
}

const commit = (repo: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
  writeFileSync(path.join(repo, file), text)
  sh(repo, "add", "-A")
  sh(repo, "commit", "-qm", file)
  return sh(repo, "rev-parse", "HEAD")
}

test("follows a release that changes its folder or what it links to, never back", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "follow-"))
  try {
    const repo = path.join(root, "repo")
    mkdirSync(repo)
    sh(repo, "init", "-q", "-b", "main")
    commit(repo, "packages/shared/a.ts", "1")
    const first = commit(repo, "extensions/one/main.ts", "1")
    symlinkSync("../../packages/shared", path.join(repo, "extensions/one/shared"))
    const linked = commit(repo, "extensions/two/x", "1")
    const elsewhere = commit(repo, "extensions/two/x", "2")
    const shared = commit(repo, "packages/shared/a.ts", "2")
    const own = commit(repo, "extensions/one/main.ts", "2")
    const dir = path.join(root, "dir")
    mkdirSync(path.join(dir, "extension-src"), { recursive: true })
    sh(root, "clone", "-q", "--bare", repo, path.join(dir, "extension-src", "o-r.git"))
    const to = async (pinned: string, release: string) =>
      await Effect.runPromise(
        followTo(dir, `github:o/r#${pinned.slice(0, 7)}`, "extensions/one", release),
      )
    // Its folder changed (the link added): it moves.
    expect(await to(first, linked)).toBe(linked)
    // Nothing of it changed: it stays.
    expect(await to(linked, elsewhere)).toBeNull()
    // Shared code it links to changed: it moves.
    expect(await to(elsewhere, shared)).toBe(shared)
    expect(await to(shared, own)).toBe(own)
    // Already there, or past it (a rollback): it stays.
    expect(await to(own, own)).toBeNull()
    expect(await to(own, first)).toBeNull()
    // One with no links out of its folder moves as its own files change, and only then.
    const plain = async (pinned: string, release: string) =>
      await Effect.runPromise(followTo(dir, `github:o/r#${pinned}`, "extensions/two", release))
    expect(await plain(linked, elsewhere)).toBe(elsewhere)
    expect(await plain(elsewhere, own)).toBeNull()
    // A release its repository hasn't: another repository's extension stays.
    expect(await to(first, "f".repeat(40))).toBeNull()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

const beat = (name: string) => ({
  jsonrpc: "2.0",
  method: "notifications/events/event",
  params: { name, data: { ok: true } },
})

test("each heartbeat carries its commit, and its schema lets it", () => {
  const f = stampCommit("abc123")
  f.inbound({ jsonrpc: "2.0", id: 7, method: "events/list", params: {} })
  const listed = f.outbound({
    jsonrpc: "2.0",
    id: 7,
    result: {
      events: [
        {
          name: "x.heartbeat",
          payloadSchema: { type: "object", properties: { ok: {} }, additionalProperties: false },
        },
        { name: "x.other", payloadSchema: { type: "object" } },
      ],
    },
  })
  expect(listed).toEqual({
    jsonrpc: "2.0",
    id: 7,
    result: {
      events: [
        {
          name: "x.heartbeat",
          payloadSchema: {
            type: "object",
            properties: { ok: {}, commit: { type: "string" } },
            additionalProperties: false,
          },
        },
        { name: "x.other", payloadSchema: { type: "object" } },
      ],
    },
  })
  expect(f.outbound(beat("x.part.heartbeat"))).toEqual({
    ...beat("x.part.heartbeat"),
    params: { name: "x.part.heartbeat", data: { ok: true, commit: "abc123" } },
  })
  expect(f.outbound(beat("x.other"))).toEqual(beat("x.other"))
})
