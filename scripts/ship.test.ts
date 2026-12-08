// ship.sh's rounds under a burst of landings: a landing a fraction of a ship apart, as tasks land
// while one deploys. The ship's stages are stand-ins (a build and a canary that take a while, a swap
// that moves `current`); its rounds, hold, turns, pressure, settle and the next round are its own.
// On Dec 8 each ship was given up for the newest landing before its canary, and none went live.
import { afterAll, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readlinkSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const root = mkdtempSync(path.join(tmpdir(), "ship-test-"))
afterAll(() => {
  // Its deploys and ships, even ones a failure left waiting.
  spawnSync("pkill", ["-f", root])
  rmSync(root, { recursive: true, force: true })
})

const S = path.join(root, "switch")
const repo = path.join(S, "repo.git")
const git = (...args: string[]) => {
  // An identity of its own: the core's machine has none.
  const id = {
    GIT_AUTHOR_NAME: "ship test",
    GIT_AUTHOR_EMAIL: "ship@test",
    GIT_COMMITTER_NAME: "ship test",
    GIT_COMMITTER_EMAIL: "ship@test",
  }
  const r = spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...id },
  })
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr}`)
  }
  return r.stdout.trim()
}
const live = () => path.basename(readlinkSync(path.join(S, "current")))
const { sleep } = Bun

// A ship: ship.sh's functions, its stages stood in for, timed (BUILD_S, READY_S) as a fraction of
// the landings' pace. A deploy: deploy.sh's turn on ship.lock (its body, as it runs on the core's
// machine): main as it is then, unless it's live or just failed.
const ship = path.join(root, "run.sh")
const deploy = path.join(root, "deploy.sh")
const log = path.join(root, "ship.log")
const setup = () => {
  mkdirSync(path.join(S, "releases", "base"), { recursive: true })
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", repo])
  spawnSync("ln", ["-sfn", path.join(S, "releases", "base"), path.join(S, "current")])
  // Beside it, as in a release: ship.sh finds os.sh beside whatever sources it.
  for (const f of ["ship.sh", "os.sh"]) {
    spawnSync("cp", [path.join(import.meta.dir, f), root])
  }
  writeFileSync(
    ship,
    `set -eu
export SWITCH_SHIP_DIR='${S}' SWITCH_HOLD_POLL=1
SWITCH_SHIP_LIB=1
. '${path.join(root, "ship.sh")}'
SELF='${ship}'
preflight() { :; }
build() { sleep \${BUILD_S:-1}; mkdir -p "$rel"; cp '${root}/ship.sh' '${root}/os.sh' "$rel/"; say "$sha built"; }
ready() { sleep \${READY_S:-0.5}; say "$sha canary healthy"; }
running_turns() { echo 0; }
go_live() { ln -sfn "$rel" "$S/current"; }
lanes() { :; }
deploy_next() { nohup sh '${deploy}' "$1" >>'${log}' 2>&1 </dev/null & }
ship "$1"
`,
  )
  writeFileSync(
    deploy,
    `set -eu
export S='${S}'
. '${root}/os.sh'
lk - "$S/landings.lock" sh -c "echo \\"\\$(date +%s) $1\\" >> '$S/landings'"
lk - "$S/ship.lock" sh -c '
  m=$(git -C "$S/repo.git" rev-parse main)
  [ "$m" != "$(basename "$(readlink "$S/current")")" ] || { echo "$m is live already"; exit 0; }
  [ "$m" != "$(cat "$S/failed" 2>/dev/null)" ] || { echo "$m failed already"; exit 0; }
  exec sh '"'${ship}'"' "$m"
'
`,
  )
}

// A landing: a commit on main, and (unless it's one whose deploy died) its deploy started.
const land = (n: number, withDeploy = true) => {
  const tree = git("mktree")
  const parent = spawnSync("git", ["-C", repo, "rev-parse", "-q", "--verify", "main"], {
    encoding: "utf-8",
  }).stdout.trim()
  const sha = git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `landing ${n}`)
  git("update-ref", "refs/heads/main", sha)
  if (withDeploy) {
    spawn("sh", ["-c", `sh '${deploy}' ${sha} >>'${log}' 2>&1`], {
      stdio: "ignore",
      detached: true,
    }).unref()
  }
  return sha
}

test(
  "a burst of landings: one goes live while they keep coming, and the newest right after",
  async () => {
    setup()
    const landings: string[] = []
    const lived = new Set<string>()
    // 16 landings 0.3 s apart (4.8 s) against a ship of 1.5 s: each lands mid-ship. The last one's
    // deploy never starts, as one that gave up waiting: the round after the ship must ship it.
    for (let i = 0; i < 16; i += 1) {
      landings.push(land(i, i < 15))
      // oxlint-disable-next-line no-await-in-loop
      await sleep(300)
      lived.add(live())
    }
    const during = [...lived].filter((r) => r !== "base")
    expect(during.length, readFileSync(log, "utf-8")).toBeGreaterThan(0)

    const last = landings.at(-1) ?? ""
    const deadline = Date.now() + 20_000
    while (live() !== last && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop
      await sleep(200)
    }
    const said = readFileSync(log, "utf-8")
    expect(live(), said).toBe(last)
    // Batched: a handful of ships for 16 landings, never one given up for a newer.
    expect(said).not.toContain("makes way")
    expect((said.match(/ built$/gmu) ?? []).length).toBeLessThan(8)
    // The landings it has, settled.
    await sleep(500)
    expect(readFileSync(path.join(S, "landings"), "utf-8").trim()).toBe("")
  },
  { timeout: 40_000 },
)
