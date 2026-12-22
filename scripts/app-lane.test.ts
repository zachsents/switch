// The desktop app's lane (ship.sh app), run whole against a GitHub and a core that answer here: the
// release's app comes from a hosted build, checked, and is named, signed and published where the keys
// are. The Mac that compiled it had no room or was too busy for most of Dec 18 to 21, so what had
// landed reached no one's app.
import { afterEach, expect, test } from "bun:test"
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

const ROOT = path.join(import.meta.dir, "..")
const APP_ID = "com.example.board"
const FEED = "https://core.example.ts.net:8446"
const SLOW = 60_000

interface Run {
  readonly id: number
  readonly sha: string
  conclusion: string | null
  /** What its artifact holds, when it isn't what the run was asked for. */
  revision?: string
  compiled?: string
  digest?: string
}

const sh = (command: string, cwd: string, env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(["sh", "-c", command], { cwd, env: { ...process.env, ...env } })
  if (p.exitCode !== 0) {
    throw new Error(`${command}: ${p.stderr.toString()}`)
  }
  return p.stdout.toString().trim()
}

const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

const { String: Text } = Schema
/** What gh posts: its fields by name. */
const fieldsOf = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Text, Text)))
const publishOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ release: Text, version: Text })),
)
const updateOf = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ version: Text, hash: Text, url: Text, sha256: Text })),
)

const worlds: { end: () => void }[] = []
afterEach(() => {
  for (const world of worlds.splice(0)) {
    world.end()
  }
})

/** An install at rest: its deploy's clone with `n` landings, a GitHub, and the core. */
const world = (n: number) => {
  const home = mkdtempSync(path.join(tmpdir(), "app-lane-"))
  const S = path.join(home, ".switch")
  const src = path.join(S, "src")
  const bin = path.join(home, ".local", "bin")
  for (const dir of [src, bin, path.join(src, "scripts"), path.join(src, "apps/desktop/scripts")]) {
    mkdirSync(dir, { recursive: true })
  }
  for (const file of ["scripts/ship.sh", "scripts/os.sh", "scripts/hosted-app.sh"]) {
    cpSync(path.join(ROOT, file), path.join(src, file))
  }
  cpSync(path.join(ROOT, "scripts/fetch-artifact.sh"), path.join(src, "scripts/fetch-artifact.sh"))
  cpSync(
    path.join(ROOT, "apps/desktop/scripts/info.sh"),
    path.join(src, "apps/desktop/scripts/info.sh"),
  )
  // Its tailnet's name, which Tailscale says.
  appendFileSync(path.join(src, "scripts/os.sh"), "tailnet_self() { echo core.example.ts.net; }\n")
  // The Developer ID's stand-in: it seals the bundle as it is when it's signed.
  writeFileSync(
    path.join(src, "scripts/sign.sh"),
    `[ "$1" != app ] || { cp "$2/Contents/Info.plist" "$2/Contents/sealed" && [ -f "$3" ]; }\n`,
  )
  const git = `git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false`
  sh("git init -q", src)
  const landings = Array.from({ length: n }, (_, i) => {
    writeFileSync(path.join(src, "landing"), String(i))
    sh(`git add -A && ${git} commit -q --no-verify -m "landing ${String(i)}"`, src)
    return sh("git rev-parse HEAD", src)
  })
  writeFileSync(
    path.join(S, "deploy.json"),
    JSON.stringify({ repo: "https://github.com/owner/repo.git", appId: APP_ID, hostId: "h" }),
  )
  /** Release `sha` goes live: its folder has its own copy of the lane, which says so as it runs. */
  const live = (sha: string) => {
    const rel = path.join(S, "releases", sha)
    mkdirSync(rel, { recursive: true })
    cpSync(path.join(src, "scripts/os.sh"), path.join(rel, "os.sh"))
    const ship = readFileSync(path.join(src, "scripts/ship.sh"), "utf-8")
    writeFileSync(path.join(rel, "ship.sh"), `echo "${sha}'s own copy"\n${ship}`)
    rmSync(path.join(S, "current"), { force: true })
    symlinkSync(rel, path.join(S, "current"))
  }

  const runs: Run[] = []
  const asked: { method: string; path: string; body: string }[] = []
  const published: { release: string; version: string }[] = []
  const hooks: { id: number; config: { url: string } }[] = []
  /** The credential each wait for a run's end came with. */
  const heard: (string | null)[] = []
  /** What happens as a build is waited on: it ends well, unless a test says otherwise. */
  const as: { built: (run: Run) => void } = {
    built: (run) => {
      run.conclusion = "success"
    },
  }

  const zipOf = (run: Run) => {
    const dir = path.join(home, `artifact-${String(run.id)}`)
    const macos = path.join(dir, "Switch.app/Contents/MacOS")
    if (!existsSync(path.join(dir, "app.zip"))) {
      mkdirSync(macos, { recursive: true })
      writeFileSync(path.join(macos, "switch-gpui"), `binary ${run.compiled ?? run.sha} binary`)
      writeFileSync(path.join(dir, "app.entitlements"), "<plist/>")
      writeFileSync(path.join(dir, "revision"), `${run.revision ?? run.sha}\n`)
      sh("tar -cf app.tar Switch.app app.entitlements revision && zip -q app.zip app.tar", dir)
    }
    return readFileSync(path.join(dir, "app.zip"))
  }

  const github = async (request: Request, at: string): Promise<Response> => {
    const body = await request.text()
    asked.push({ method: request.method, path: at, body })
    const api = at.replace("/repos/owner/repo/", "")
    const one = /^actions\/(?:runs|artifacts)\/(?<id>\d+)/u.exec(api)?.groups?.id
    const run = runs.find((r) => String(r.id) === one)
    if (/^actions\/workflows\/\w+\.yml\/runs$/u.test(api)) {
      const listed = runs.map((r) => ({
        id: r.id,
        display_title: `Desktop ${r.sha}`,
        conclusion: r.conclusion,
        created_at: new Date().toISOString().replace(/\.\d+Z$/u, "Z"),
      }))
      return Response.json({ workflow_runs: listed.toReversed() })
    }
    if (api.endsWith("/dispatches")) {
      const { "inputs[sha]": sha = "" } = fieldsOf(body)
      runs.push({ id: 50_967_311_000 + runs.length, sha, conclusion: null })
      return Response.json({ workflow_run_id: runs.at(-1)?.id })
    }
    if (api === "hooks") {
      if (request.method === "GET") {
        return Response.json(hooks)
      }
      const { "config[url]": url = "" } = fieldsOf(body)
      hooks.push({ id: hooks.length + 1, config: { url } })
      return Response.json({})
    }
    if (run === undefined) {
      return new Response("Not found", { status: 404 })
    }
    if (api.endsWith("/artifacts")) {
      const sum = run.digest ?? digest(zipOf(run))
      return Response.json({ artifacts: [{ id: run.id, name: "app", digest: `sha256:${sum}` }] })
    }
    if (api.endsWith("/zip")) {
      return new Response(null, {
        status: 302,
        headers: { location: `${new URL(request.url).origin}/blob/${String(run.id)}` },
      })
    }
    if (api.endsWith("/log")) {
      return new Response("build\tBundle\terror[E0425]: cannot find value `x`\n")
    }
    return Response.json({
      status: run.conclusion === null ? "in_progress" : "completed",
      conclusion: run.conclusion,
    })
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const url = new URL(request.url)
      const at = url.pathname
      if (at.startsWith("/repos/")) {
        return await github(request, at)
      }
      if (at.startsWith("/blob/")) {
        const run = runs.find((r) => at.endsWith(String(r.id)))
        return run === undefined ? new Response("", { status: 404 }) : new Response(zipOf(run))
      }
      if (at === "/runs/hook") {
        return new Response("https://hooks.example.com/in/_core/secret")
      }
      if (at === "/runs/ended") {
        heard.push(request.headers.get("authorization"))
        const run = runs.find((r) => String(r.id) === url.searchParams.get("run"))
        if (run !== undefined) {
          as.built(run)
        }
        return new Response(run?.conclusion ?? "")
      }
      if (at === "/app-published") {
        published.push(publishOf(await request.text()))
        return new Response("recorded")
      }
      return new Response("Not found", { status: 404 })
    },
  })

  const tool = (name: string, text: string) => {
    writeFileSync(path.join(bin, name), text)
    chmodSync(path.join(bin, name), 0o755)
  }
  // gh, asking the GitHub here; its --jq is jq's.
  tool(
    "gh",
    `#!${process.execPath}
const [verb, ...rest] = process.argv.slice(2)
if (verb === "auth") { console.log("token"); process.exit(0) }
const github = process.env.GITHUB
if (verb === "run") {
  process.stdout.write(await (await fetch(\`\${github}/repos/owner/repo/actions/runs/\${rest[1]}/log\`)).text())
  process.exit(0)
}
let q = ".", method = "GET", at = ""
const fields = {}
for (let i = 0; i < rest.length; i += 1) {
  const a = rest[i]
  if (a === "--jq") { q = rest[i += 1] }
  else if (a === "-X") { method = rest[i += 1] }
  else if (a === "-f" || a === "-F") { const [k, ...v] = rest[i += 1].split("="); fields[k] = v.join("=") }
  else { at = a }
}
const body = method === "GET" ? undefined : JSON.stringify(fields)
const said = await fetch(\`\${github}/\${at}\`, { method, body })
if (!said.ok) { process.exit(1) }
const read = Bun.spawnSync(["jq", "-r", q], { stdin: Buffer.from(await said.text()), stderr: "inherit" })
process.stdout.write(read.stdout)
process.exit(read.exitCode)
`,
  )
  tool(
    "curl",
    `#!/bin/sh
for a; do shift; set -- "$@" "$(printf %s "$a" | sed "s#^https://api.github.com#$GITHUB#")"; done
exec /usr/bin/curl "$@"
`,
  )

  const running = async (command: string[], env: Record<string, string>) => {
    const p = Bun.spawn(command, {
      cwd: src,
      env: { ...process.env, HOME: home, GITHUB: server.url.origin, ...env },
      stdout: "pipe",
      stderr: "pipe",
    })
    const said = await new Response(p.stdout).text()
    await p.exited
    return said
  }
  /** The lane for release `sha`, to its end: what it says. */
  const lane = async (sha: string) =>
    await running(["sh", path.join(S, "releases", sha, "ship.sh"), "app", sha], {
      XDG_STATE_HOME: path.join(home, "state"),
      SWITCH_SHIP_DIR: S,
      SWITCH_SHIP_PORT: String(server.port),
    })
  /** hosted-app.sh as a script on another machine runs it. */
  const hosted = async (args: string[]) => {
    const said = await running(["sh", path.join(src, "scripts/hosted-app.sh"), ...args], {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GH_REPO: "owner/repo",
      SWITCH_URL: server.url.origin,
      SWITCH_TOKEN: "script-token",
    })
    return said.trim()
  }

  /** Another landing's ship under way, until it's ended: it holds the ship's lock. */
  const shipping = async () => {
    const held = `. "$0"; lk 0 "$1" sh -c 'echo held; read -r _'`
    const p = Bun.spawn(
      ["sh", "-c", held, path.join(src, "scripts/os.sh"), path.join(S, "ship.lock")],
      {
        env: { ...process.env, HOME: home },
        stdin: "pipe",
        stdout: "pipe",
      },
    )
    await p.stdout.getReader().read()
    return async () => {
      await p.stdin.end()
      await p.exited
    }
  }

  const feed = path.join(S, "updates-gpui")
  /** The feed's update.json, and what the app it names holds. */
  const onFeed = () => {
    if (!existsSync(path.join(feed, "update.json"))) {
      return null
    }
    const update = updateOf(readFileSync(path.join(feed, "update.json"), "utf-8"))
    const out = mkdtempSync(path.join(home, "out-"))
    sh(`unzip -q "${path.join(feed, update.url)}" -d "${out}"`, home)
    const contents = path.join(out, "Switchboard.app/Contents")
    return {
      update,
      sum: digest(readFileSync(path.join(feed, update.url))),
      info: readFileSync(path.join(contents, "Info.plist"), "utf-8"),
      sealed: readFileSync(path.join(contents, "sealed"), "utf-8"),
    }
  }

  worlds.push({
    end: () => {
      void server.stop(true)
      rmSync(home, { recursive: true, force: true })
    },
  })
  return {
    landings,
    live,
    runs,
    asked,
    published,
    hooks,
    heard,
    as,
    lane,
    hosted,
    shipping,
    onFeed,
  }
}

test(
  "a release's app comes from its hosted build, and is named and signed here",
  async () => {
    const w = world(1)
    const [sha = ""] = w.landings
    w.live(sha)
    const said = await w.lane(sha)
    expect(said).toContain(`app ${sha} published`)
    const got = w.onFeed()
    expect(got?.update.hash).toBe(sha)
    expect(got?.update.sha256).toBe(got?.sum)
    expect(got?.info).toContain(`<key>CFBundleIdentifier</key><string>${APP_ID}</string>`)
    expect(got?.info).toContain(`<key>SwitchUpdates</key><string>${FEED}</string>`)
    expect(got?.info).toContain(`<string>${got?.update.version ?? "?"}</string>`)
    // Signed once it was named: what the signature seals is what it runs as.
    expect(got?.sealed).toBe(got?.info ?? "")
    expect(w.published).toEqual([{ release: sha, version: got?.update.version ?? "" }])
  },
  SLOW,
)

test(
  "GitHub is given a public commit and nothing of the install's, and is asked only as a run ends",
  async () => {
    const w = world(1)
    const [sha = ""] = w.landings
    w.live(sha)
    await w.lane(sha)
    await w.lane(sha)
    const posts = w.asked.filter((a) => a.method === "POST")
    expect(posts.map((p) => p.path)).toEqual([
      "/repos/owner/repo/actions/workflows/desktop.yml/dispatches",
      "/repos/owner/repo/hooks",
    ])
    expect(fieldsOf(posts[0]?.body)).toEqual({
      ref: "main",
      "inputs[sha]": sha,
      return_run_details: "true",
    })
    // The hook's address is GitHub's to keep: a repository's admins alone read it.
    expect(w.hooks).toEqual([
      { id: 1, config: { url: "https://hooks.example.com/in/_core/secret" } },
    ])
    expect(w.asked.some((a) => a.body.includes(APP_ID) || a.body.includes("ts.net"))).toBe(false)
    // Before the core held the wait and after, then once as the second lane found it built.
    expect(w.asked.filter((a) => /\/runs\/\d+$/u.test(a.path))).toHaveLength(3)
  },
  SLOW,
)

test(
  "a build that fails is an error naming its log, and the feed keeps what it had",
  async () => {
    const w = world(2)
    const [first = "", second = ""] = w.landings
    w.live(first)
    await w.lane(first)
    w.live(second)
    w.as.built = (run) => {
      run.conclusion = "failure"
    }
    const said = await w.lane(second)
    const page = `https://github.com/owner/repo/actions/runs/${String(w.runs[1]?.id)}`
    expect(said).toContain("cannot find value `x`")
    expect(said).toContain(`app ${second} FAILED: its build ended in failure: ${page}`)
    expect(w.onFeed()?.update.hash).toBe(first)
    expect(w.published).toHaveLength(1)
    // Asked for again, it's made again: what failed may have been GitHub's.
    w.as.built = (run) => {
      run.conclusion = "success"
    }
    await w.lane(second)
    expect(w.runs.map((r) => r.sha)).toEqual([first, second, second])
    expect(w.onFeed()?.update.hash).toBe(second)
  },
  SLOW,
)

test(
  "a script on another machine hears a build's end from the core, with its own credential",
  async () => {
    const w = world(1)
    const [sha = ""] = w.landings
    const run = await w.hosted(["start", sha, "iphone"])
    expect(await w.hosted(["ended", run])).toBe("success")
    expect(w.heard).toEqual(["Bearer script-token"])
    expect(w.asked[1]?.path).toContain("/workflows/iphone.yml/dispatches")
  },
  SLOW,
)

test.each([
  ["whose checksum isn't the one its run uploaded", { digest: "0".repeat(64) }],
  ["made at another commit", { revision: "f".repeat(40) }],
  ["with another commit's binary in it", { compiled: "f".repeat(40) }],
])(
  "an app %s is never published",
  async (_, wrong) => {
    const w = world(1)
    const [sha = ""] = w.landings
    w.live(sha)
    w.as.built = (run) => {
      Object.assign(run, wrong, { conclusion: "success" })
    }
    expect(await w.lane(sha)).toContain(`app ${sha} FAILED: its build wasn't taken`)
    expect(w.onFeed()).toBeNull()
  },
  SLOW,
)

test(
  "what lands while one builds is one build, the newest's",
  async () => {
    const w = world(3)
    const [first = "", , third = ""] = w.landings
    w.live(first)
    w.as.built = (run) => {
      w.live(third)
      run.conclusion = "success"
    }
    const said = await w.lane(first)
    expect(w.published.map((p) => p.release)).toEqual([first, third])
    expect(w.runs.map((r) => r.sha)).toEqual([first, third])
    // By that release's own copy, whose scripts may take other arguments than the first's.
    expect(said.split("'s own copy")).toHaveLength(3)
    expect(said).toContain(`${third}'s own copy`)
  },
  SLOW,
)

test(
  "a build dropped for a newer one is left to that landing's ship while it's under way",
  async () => {
    const w = world(1)
    const [sha = ""] = w.landings
    w.live(sha)
    w.as.built = (run) => {
      run.conclusion = "cancelled"
    }
    const shipped = await w.shipping()
    const said = await w.lane(sha)
    await shipped()
    expect(said).toContain(`app ${sha}: a newer landing's build took its place`)
    expect(said).not.toContain("FAILED")
    expect(w.runs).toHaveLength(1)
    expect(w.onFeed()).toBeNull()
  },
  SLOW,
)

test(
  "a build dropped for a newer one is taken from the newest live release, or made again if none came",
  async () => {
    const w = world(2)
    const [first = "", second = ""] = w.landings
    w.live(first)
    const drops = [
      () => {},
      () => {
        w.live(second)
      },
    ]
    w.as.built = (run) => {
      const drop = drops.shift()
      drop?.()
      run.conclusion = drop === undefined ? "success" : "cancelled"
    }
    const said = await w.lane(first)
    expect(said).not.toContain("FAILED")
    expect(w.runs.map((r) => r.sha)).toEqual([first, first, second])
    expect(w.published.map((p) => p.release)).toEqual([second])
  },
  SLOW,
)

test(
  "a rollback never takes the app back to an older release's",
  async () => {
    const w = world(2)
    const [first = "", second = ""] = w.landings
    w.live(second)
    w.as.built = (run) => {
      w.live(first)
      run.conclusion = "success"
    }
    await w.lane(second)
    expect(w.published.map((p) => p.release)).toEqual([second])
  },
  SLOW,
)
