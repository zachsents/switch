// The repositories on this machine, and what in them isn't saved: changes not committed, commits on
// no remote, stashes on no remote, a repository with no remote, and a worktree whose work merged
// and is only left over. What the core's measures read (autonomy measures.ts `unsaved`): left past
// a day, it's trouble that wakes a task to save it. The user, Dec 5: everything committed and
// pushed, kept that way by the app, never caught by hand.
// - Saved counts as on a remote, any remote; a repository's own bare store (a worktree of a bare
//   repository with no remote) is its store, so its commits count as saved there.
// - A dirty worktree saved as it is (a snapshot commit pushed, kept as `refs/worktree/switch-saved`)
//   counts as saved until it changes again.
// - `git config switch.keep <why>` in a repository leaves it out: an archive copy, someone else's.
// - A branch whose upstream is gone landed through a pull request and was deleted: not unsaved.
import { existsSync, lstatSync, readdirSync, rmSync, statSync } from "node:fs"
import type { Dirent } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

export interface Issue {
  readonly kind: "uncommitted" | "unpushed" | "no-remote" | "stash" | "merged-worktree"
  /** A few words: how many files or commits, which branch. */
  readonly detail: string
  /** When it was last touched (ms): the newest changed file, commit or stash. */
  readonly since: number
}

export interface Repo {
  readonly path: string
  readonly issues: readonly Issue[]
}

/** How deep under the home folder it looks, and what it never walks into. */
const DEPTH = 5
const SKIP = new Set([
  ".git",
  "node_modules",
  "target",
  ".build",
  "DerivedData",
  ".venv",
  "venv",
  ".pydeps",
  "__pycache__",
])
/** The home folder's folders it leaves: what macOS guards (reading can prompt or hang), and caches. */
const HOME_SKIP = new Set([
  "Library",
  "Desktop",
  "Documents",
  "Downloads",
  "Movies",
  "Music",
  "Pictures",
  "Public",
  "Applications",
  "snap",
])
/** Changed files it reads the times of, at most. */
const STAT_MAX = 300
const TIMEOUT_MS = 60_000

const entries = (folder: string): Dirent[] => {
  try {
    return readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
}

/** Every folder with a `.git` under `home`, past what it skips; at the home level, hidden ones too. */
export const reposUnder = (home = homedir(), depth = DEPTH) => {
  const found: string[] = []
  const folders: [string, number][] = [[home, 0]]
  for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
    const [folder, level] = next
    if (folder !== home && existsSync(path.join(folder, ".git"))) {
      found.push(folder)
    }
    if (level === depth) {
      continue
    }
    for (const e of entries(folder)) {
      const top = folder === home && (e.name.startsWith(".") || HOME_SKIP.has(e.name))
      if (e.isDirectory() && !e.isSymbolicLink() && !top && !SKIP.has(e.name)) {
        folders.push([path.join(folder, e.name), level + 1])
      }
    }
  }
  return found.toSorted()
}

interface Ran {
  readonly code: number
  readonly out: string
}

const git = async (cwd: string, args: readonly string[], env?: Record<string, string>) => {
  const proc = Bun.spawn(["nice", "-n", "10", "git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "ignore",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", ...env },
  })
  const timer = setTimeout(() => {
    proc.kill()
  }, TIMEOUT_MS)
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
  clearTimeout(timer)
  return { code, out } satisfies Ran
}

/** What a git command printed, trimmed. */
const text = async (cwd: string, args: readonly string[]) => {
  const r = await git(cwd, args)
  return r.out.trim()
}

const lines = (s: string) => s.split("\n").filter((l) => l !== "")
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

const mtime = (p: string) => {
  try {
    return lstatSync(p).mtimeMs
  } catch {
    return 0
  }
}

/** The newest change among the changed paths `status -z` gives, and how many there are. */
const changes = (repo: string, status: string) => {
  const parts = status.split("\0").filter((p) => p !== "")
  const paths: string[] = []
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i] ?? ""
    paths.push(p.slice(3))
    // A rename names its source next.
    if (p.startsWith("R") || p.startsWith("C")) {
      i += 1
    }
  }
  let newest = 0
  for (const p of paths.slice(0, STAT_MAX)) {
    newest = Math.max(newest, mtime(path.join(repo, p)))
  }
  return { count: paths.length, newest }
}

/** Whether a dirty worktree is saved as it is: its snapshot's tree is the one kept, on a remote. */
const savedAsIs = async (repo: string, gitDir: string) => {
  const kept = await git(repo, [
    "rev-parse",
    "-q",
    "--verify",
    "refs/worktree/switch-saved^{commit}",
  ])
  if (kept.code !== 0) {
    return false
  }
  const sha = kept.out.trim()
  const remote = await git(repo, ["rev-list", "--count", sha, "--not", "--remotes"])
  if (remote.out.trim() !== "0") {
    return false
  }
  const index = path.join(
    Bun.env.TMPDIR ?? "/tmp",
    `switch-saved-${process.pid}-${Date.now().toString(36)}`,
  )
  try {
    await Bun.write(index, Bun.file(path.join(gitDir, "index")))
    const env = { GIT_INDEX_FILE: index }
    await git(repo, ["add", "-A", "."], env)
    const tree = await git(repo, ["write-tree"], env)
    const keptTree = await git(repo, ["rev-parse", `${sha}^{tree}`])
    return tree.code === 0 && tree.out.trim() === keptTree.out.trim()
  } catch {
    return false
  } finally {
    rmSync(index, { force: true })
  }
}

/** What isn't saved across a repository's branches and stashes: once per repository. */
const commitsUnsaved = async (repo: string): Promise<Issue[]> => {
  const issues: Issue[] = []
  const remotes = lines(await text(repo, ["remote"]))
  if (remotes.length === 0) {
    const last = await git(repo, ["log", "-1", "--format=%ct"])
    if (last.code === 0 && last.out.trim() !== "") {
      issues.push({ kind: "no-remote", detail: "no remote", since: 1000 * Number(last.out.trim()) })
    }
    return issues
  }
  const refs = await git(repo, [
    "for-each-ref",
    "refs/heads",
    "--format=%(refname:short)%09%(upstream:track)%09%(committerdate:unix)",
  ])
  const branches = lines(refs.out)
    .map((line) => line.split("\t"))
    .filter(([, track]) => track !== "[gone]")
  const ahead = await Promise.all(
    branches.map(async ([branch = ""]) =>
      Number(
        await text(repo, ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes"]),
      ),
    ),
  )
  for (const [i, [branch = "", , at = "0"]] of branches.entries()) {
    const n = ahead[i] ?? 0
    if (n > 0) {
      issues.push({
        kind: "unpushed",
        detail: `${branch}: ${plural(n, "commit")}`,
        since: 1000 * Number(at),
      })
    }
  }
  const stashes = lines(await text(repo, ["stash", "list", "--format=%H %ct"])).map((s) =>
    s.split(" "),
  )
  const off = await Promise.all(
    stashes.map(
      async ([sha = ""]) =>
        (await text(repo, ["rev-list", "--count", sha, "--not", "--remotes"])) !== "0",
    ),
  )
  const left = stashes.filter((_, i) => off[i] === true)
  if (left.length > 0) {
    const newest = Math.max(...left.map(([, at = "0"]) => 1000 * Number(at)))
    issues.push({
      kind: "stash",
      detail: `${left.length} ${left.length === 1 ? "stash" : "stashes"}`,
      since: newest,
    })
  }
  return issues
}

/** One repository or worktree; `seen` holds the repositories whose branches were already read. */
const look = async (repo: string, seen: Set<string>): Promise<Repo | null> => {
  const dirs = await git(repo, [
    "rev-parse",
    "--absolute-git-dir",
    "--path-format=absolute",
    "--git-common-dir",
  ])
  // A worktree whose repository is gone (a copy), or not a repository at all.
  if (dirs.code !== 0) {
    return null
  }
  const [gitDir = "", common = ""] = lines(dirs.out)
  if ((await text(repo, ["config", "--get", "switch.keep"])) !== "") {
    return null
  }
  const issues: Issue[] = []
  const status = await git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
  const changed = changes(repo, status.out)
  if (changed.count > 0 && !(await savedAsIs(repo, gitDir))) {
    issues.push({
      kind: "uncommitted",
      detail: plural(changed.count, "file"),
      since: changed.newest,
    })
  }
  const bare = (await text(common, ["rev-parse", "--is-bare-repository"])) === "true"
  const store = bare && (await text(repo, ["remote"])) === ""
  if (!store && !seen.has(common)) {
    seen.add(common)
    issues.push(...(await commitsUnsaved(repo)))
  }
  // A linked worktree, clean, whose HEAD its default branch already holds: done with.
  const linked = gitDir !== common
  if (linked && changed.count === 0) {
    const head = await text(repo, ["symbolic-ref", "-q", "--short", "HEAD"])
    const has = await Promise.all(
      ["main", "master"].map(async (b) => {
        const r = await git(repo, ["rev-parse", "-q", "--verify", `refs/heads/${b}`])
        return r.code === 0 ? b : null
      }),
    )
    const main = has.find((b) => b !== null) ?? null
    if (main !== null && head !== main) {
      const merged = await git(repo, ["merge-base", "--is-ancestor", "HEAD", main])
      if (merged.code === 0) {
        const at = Math.max(
          mtime(path.join(gitDir, "logs", "HEAD")),
          mtime(path.join(gitDir, "HEAD")),
        )
        issues.push({ kind: "merged-worktree", detail: `merged into ${main}`, since: at })
      }
    }
  }
  return issues.length === 0 ? null : { path: repo, issues }
}

/** Every repository under the home folder with something unsaved, one at a time. */
export const unsavedRepos = async (home = homedir()): Promise<Repo[]> => {
  const seen = new Set<string>()
  const repos = reposUnder(home).filter(
    (r) => statSync(r, { throwIfNoEntry: false })?.isDirectory() === true,
  )
  const found: Repo[] = []
  // One at a time, at a low priority: a look is never in a hurry, and the machine's own work is.
  for (const repo of repos) {
    // oxlint-disable-next-line no-await-in-loop
    const r = await look(repo, seen).catch(() => null)
    if (r !== null) {
      found.push(r)
    }
  }
  return found
}
