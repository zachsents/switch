// Every host runs the core's release, wherever the landing that made it came from: forward after a
// ship, back after a rollback. As Rust Switchboard's appendages each took every release themselves,
// "so it reaches every Mac the person uses, not only the one that deployed"
// (crates/macos/src/update.rs). The core says its release first on each host's link (`release`,
// with the builds it carries); a host on another one takes the core's before its hello, so it
// offers nothing to the new core and no turn the swap paused is cut again by its update. It fetches
// its target's build from `/hosts/build` with its own credential and checks it: on a Mac,
// Apple-anchored and signed with the identifier and team of the bundle running; elsewhere, by the
// SHA-256 the core stated. It swaps it in on disk and exits, and launchd (KeepAlive) or systemd
// (Restart=always) starts the new one. A build without a release (dev) says none and takes none; a
// bundle signed without a team can't tell a release is its own, so it takes none either.
//
// A release on its way is fetched ahead, as the deploy once fetched a workstation's bundle as soon
// as it was built: once its canary passes, the live core tells its hosts (`next`), and each fetches
// and checks its build then. When the deploy pauses the turns to swap the core, it says so (`next`,
// `now`), and a host holding that release swaps it in and exits in the same pause, so it's back as
// soon as the new core listens.
//
// A release's builds are scripts/ship.sh's, each packed once as it's built: the signed host bundle
// for the core's own target, zipped (`host-<target>.zip`), and a `host-<target>.tar.gz` (beside it,
// its SHA-256) for each other target a host said it runs in its hello, kept in `<dir>/host-targets`.
import { existsSync, readdirSync, readFileSync, appendFileSync } from "node:fs"
import { mkdir, readdir, rename, rm, symlink } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { defineEvent } from "@switch/brain"
import { Effect, Schema } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"

import { CoreConfig } from "./config.ts"
import type { ToHost } from "./link.ts"
import { paced, passed } from "./web.ts"

declare const SWITCH_RELEASE: string | undefined
/** This build's commit, set by scripts/build-core.ts; null in dev. */
export const RELEASE: string | null = typeof SWITCH_RELEASE === "string" ? SWITCH_RELEASE : null
/** What this build runs on, as Bun's targets name it after `bun-`: "darwin-arm64", "linux-x64". */
export const TARGET = `${process.platform}-${process.arch}`

const TARGET_NAME = /^[a-z0-9]+-[a-z0-9]+$/u

type Release = Extract<ToHost, { t: "release" }>
type Next = Extract<ToHost, { t: "next" }>

/** A release's name: the commit it was built from. */
export const RELEASE_NAME = /^[0-9a-f]{40}$/u

/** The builds in a release's folder, by target. */
export const buildsOf = (dir: string, release: string) => {
  const folder = path.join(dir, "releases", release)
  const builds: Record<string, string | null> = {}
  if (existsSync(folder)) {
    for (const name of readdirSync(folder)) {
      const zipped = /^host-(?<target>darwin-.+)\.zip$/u.exec(name)?.groups?.target
      const target = /^host-(?<target>.+)\.tar\.gz\.sha256$/u.exec(name)?.groups?.target
      if (zipped !== undefined && TARGET_NAME.test(zipped)) {
        builds[zipped] = null
      } else if (target !== undefined && TARGET_NAME.test(target)) {
        builds[target] = readFileSync(path.join(folder, name), "utf-8").trim()
      }
    }
  }
  return builds
}

/** The core's release and its builds. */
export const releaseOf = (dir: string): Release => ({
  t: "release",
  release: RELEASE,
  builds: RELEASE === null ? {} : buildsOf(dir, RELEASE),
})

/** A target a host said it runs, kept for the next ship to build. */
export const noteTarget = (dir: string, target: string) => {
  const file = path.join(dir, "host-targets")
  const known = existsSync(file) ? readFileSync(file, "utf-8").split("\n") : []
  if (TARGET_NAME.test(target) && !known.includes(target)) {
    appendFileSync(file, `${target}\n`)
  }
}

/** A build's size in bytes, in a header of its own: Bun drops a streamed body's Content-Length. */
const SIZE = "Switch-Size"

/**
 * GET /hosts/build?target=linux-x64[&release=<sha>]: a release's build for a target (the core's own
 * unless named), to a host's credential.
 */
export const buildRoute = HttpRouter.add("GET", "/hosts/build", (request) =>
  Effect.gen(function* serving() {
    const c = yield* CoreConfig
    const params = new URL(request.url, "http://core").searchParams
    const target = params.get("target") ?? ""
    const release = params.get("release") ?? RELEASE ?? ""
    if (!RELEASE_NAME.test(release) || !TARGET_NAME.test(target)) {
      return HttpServerResponse.text("No such build", { status: 404 })
    }
    const archive = path.join(
      c.dir,
      "releases",
      release,
      target.startsWith("darwin-") ? `host-${target}.zip` : `host-${target}.tar.gz`,
    )
    const { size } = Bun.file(archive)
    return existsSync(archive)
      ? passed(new Response(paced(archive, 0, size), { headers: { [SIZE]: String(size) } }))
      : HttpServerResponse.text("No such build", { status: 404 })
  }),
)

const run = async (argv: readonly string[]) => {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { out, err, code }
}

/** The running bundle's identifier and team, from its own signature: null when it has no team. */
const signer = async (bundle: string) => {
  const said = await run(["codesign", "-dv", bundle])
  const shown = said.err.split("\n")
  const field = (key: string) =>
    shown
      .find((line) => line.startsWith(`${key}=`))
      ?.slice(key.length + 1)
      .trim()
  const identifier = field("Identifier")
  const team = field("TeamIdentifier")
  return identifier === undefined || team === undefined || !/^[A-Z0-9]+$/u.test(team)
    ? null
    : { identifier, team }
}

/** The core went away while a build came down (a deploy's own swap, the network): worth another try. */
export class UnreachedError extends Error {
  override name = "UnreachedError"
}

/** Waits before each retry of a dropped download: a core mid-swap, a Mac waking from sleep. */
export const RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 15_000, 30_000]

/**
 * `attempt` again after each wait in `delays` while it fails as UnreachedError, then that error
 * once they're spent. Any other error is the build's own and goes up at once.
 */
export const retried = async <T>(
  attempt: () => Promise<T>,
  delays: readonly number[] = RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = async (ms) => {
    await Bun.sleep(ms)
  },
): Promise<T> => {
  const [delay, ...rest] = delays
  if (delay === undefined) {
    return await attempt()
  }
  try {
    return await attempt()
  } catch (error) {
    if (!(error instanceof UnreachedError)) {
      throw error
    }
  }
  await sleep(delay)
  return await retried(attempt, rest, sleep)
}

/** A release's build fetched whole into `file`, and its SHA-256, a dropped download tried again. */
const fetchBuild = async (url: string, release: string, file: string) =>
  await retried(async () => {
    try {
      return await download(url, release, file)
    } catch (error) {
      // Bun's fetch fails a dropped connection with a TypeError; any other error is the build's.
      if (!(error instanceof TypeError)) {
        throw error
      }
      throw new UnreachedError(`The core went away mid-download: ${error.message}`, {
        cause: error,
      })
    }
  })

/** One try at a build. One that ends short of the size the core said was dropped, not a bad build. */
export const download = async (url: string, release: string, file: string) => {
  const build = new URL(url)
  const token = build.searchParams.get("token") ?? ""
  build.protocol = build.protocol === "wss:" ? "https:" : "http:"
  build.pathname = "/hosts/build"
  build.search = ""
  build.searchParams.set("target", TARGET)
  build.searchParams.set("release", release)
  const response = await fetch(build, { headers: { authorization: `Bearer ${token}` } })
  if (!response.ok || response.body === null) {
    throw new Error(`The core gave no build (${response.status})`)
  }
  const bytes: ReadableStream<Uint8Array> = response.body
  const writer = Bun.file(file).writer()
  const hash = new Bun.CryptoHasher("sha256")
  let got = 0
  for await (const chunk of bytes) {
    got += chunk.byteLength
    hash.update(chunk)
    void writer.write(chunk)
  }
  await writer.end()
  const size = response.headers.get(SIZE)
  if (size !== null && got < Number(size)) {
    throw new UnreachedError(`The download ended at ${got} of ${size} bytes`)
  }
  return hash.digest("hex")
}

/** On a Mac, the running bundle. */
const bundle = path.resolve(process.execPath, "..", "..", "..")
/**
 * On a Mac, where the host keeps the bundles it isn't running: out of /Applications, where macOS
 * records each copy it sees as the app (LaunchServices) and Local Network privacy took one of them
 * for the host's. On the same volume, so each moves in and out by a rename.
 */
const switchDir = process.env.SWITCH_DIR ?? "~/.switch"
const kept = path.join(
  switchDir.startsWith("~/") ? path.join(homedir(), switchDir.slice(2)) : switchDir,
  "host",
  "bundles",
)
/** Each release staged in its own folder. */
const staging = path.join(kept, "staged")
const freshOf = (release: string) => path.join(staging, release, path.basename(bundle))

/** On a Mac: the release's bundle fetched and checked as this one's, beside the running one. */
const stageBundle = async (url: string, release: string) => {
  if (!bundle.endsWith(".app")) {
    throw new Error(`${process.execPath} isn't in a bundle`)
  }
  const signed = await signer(bundle)
  if (signed === null) {
    throw new Error(`${bundle} isn't signed by a team, so it can't tell a release is its own`)
  }
  const work = path.join(staging, release)
  await rm(work, { recursive: true, force: true })
  await mkdir(work, { recursive: true })
  const zip = path.join(work, "bundle.zip")
  await fetchBuild(url, release, zip)
  const unpacked = await run(["ditto", "-x", "-k", zip, work])
  await rm(zip, { force: true })
  if (unpacked.code !== 0) {
    throw new Error(`The bundle didn't unpack: ${unpacked.err.trim()}`)
  }
  const requirement = `anchor apple generic and identifier "${signed.identifier}" and certificate leaf[subject.OU] = "${signed.team}"`
  const verified = await run([
    "codesign",
    "--verify",
    "--deep",
    "--strict",
    `-R=${requirement}`,
    freshOf(release),
  ])
  if (verified.code !== 0) {
    throw new Error(`Its signature doesn't check out: ${verified.err.trim()}`)
  }
}

/**
 * On a Mac, the bundles swapped out, each in a folder named for its release, kept while a run it
 * started goes on (kept-runs.ts): deleted under it, macOS refuses that run its privacy grants
 * (Full Disk Access, the external drive, Contacts: a test run from a deleted copy was refused all
 * three on Dec 12, one from a copy moved elsewhere none).
 */
const retired = path.join(kept, "retired")
/** Where hosts before Dec 12 set them aside and staged them, in /Applications. */
const legacy = { retired: `${bundle}.old`, staged: `${bundle}.new` }
const retiredOf = (release: string) => path.join(retired, release, path.basename(bundle))

const lsregister =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"

/**
 * On a Mac: LaunchServices' records of the bundle at these paths dropped, so only the live bundle
 * has one. macOS records each copy it sees in /Applications (each staged and set-aside release) and
 * keeps the record once the copy moves or goes. Local Network privacy caches the Mach-O UUID of one
 * of them for the host's id, which it judges a connection by when the run responsible for it has
 * ended: on Dec 12, with 86 records, it cached none ("Populating the cache with 0 UUID(s)"), then a
 * set-aside release's, and refused those connections.
 */
const unregister = async (paths: readonly string[]) => {
  await Promise.all(paths.map(async (at) => await run([lsregister, "-u", at])))
}

/** Why a staged bundle isn't where it should be: what's there instead, so the cause shows. */
const missingStaged = async (fresh: string) => {
  const folder = path.dirname(fresh)
  const found = existsSync(folder) ? await readdir(folder) : null
  return found === null
    ? `The staged bundle isn't at ${fresh}: its folder is gone too, removed after it was unpacked`
    : `The staged bundle isn't at ${fresh}: its folder holds ${found.join(", ") || "nothing"}`
}

/**
 * On a Mac: a staged bundle in place of the live one, the live one set aside. Nothing moves unless
 * the staged one is there, so the live bundle is never out of its place for a swap that can't
 * finish. One set aside before is never deleted here, as a run may go on from it (pruneRetired
 * does, once none does): the live one goes beside it. Where the live one went.
 */
export const swapIn = async (paths: {
  readonly live: string
  readonly fresh: string
  readonly old: string
}) => {
  if (!existsSync(paths.fresh)) {
    throw new Error(await missingStaged(paths.fresh))
  }
  const old = existsSync(paths.old)
    ? path.join(path.dirname(paths.old), crypto.randomUUID(), path.basename(paths.old))
    : paths.old
  await mkdir(path.dirname(old), { recursive: true })
  await rename(paths.live, old)
  try {
    await rename(paths.fresh, paths.live)
  } catch (error) {
    await rename(old, paths.live)
    throw error
  }
  return old
}

/**
 * `swap`, one at a time: a release asked for again, during its swap or after it, gets that swap's
 * end, and another waits for it. A take whose link dropped goes on, and the next link's take asks
 * for the same release (Dec 25 21:44: both waited on one download, and swapped at once as it ended).
 */
export const oneSwap = (swap: (release: string) => Promise<void>) => {
  let last: { readonly release: string; readonly done: Promise<void> } | null = null
  return async (release: string) => {
    if (last?.release !== release) {
      const before = last?.done
      const done = (async () => {
        await before?.catch(() => null)
        await swap(release)
      })()
      last = { release, done }
    }
    await last.done
  }
}

/** The release whose bundle is swapped in on disk, while this run goes on until it exits. */
let swapped: string | null = null

/** On a Mac: a staged bundle in place of the running one, the running one set aside. */
const swapBundle = async (release: string) => {
  const fresh = freshOf(release)
  // The live bundle is this run's own until a swap, then the release's swapped in.
  const old = await swapIn({ live: bundle, fresh, old: retiredOf(swapped ?? RELEASE ?? "dev") })
  swapped = release
  await rm(staging, { recursive: true, force: true })
  await unregister([fresh, old])
}

/**
 * On a Mac in a release's bundle, its code as runs it starts name it (kept-runs.ts): this release,
 * and whether another's bundle is still on disk. Null elsewhere.
 */
export const hostCode =
  process.platform === "darwin" && bundle.endsWith(".app") && RELEASE !== null
    ? {
        id: RELEASE,
        present: (id: string) => id === RELEASE || existsSync(retiredOf(id)),
      }
    : null

/** On a Mac: the bundles set aside that no run still runs from, deleted. */
export const pruneRetired = async (inUse: ReadonlySet<string>) => {
  if (hostCode === null) {
    return
  }
  // Those a host before set aside in /Applications: moved out, by a rename the runs from them
  // carry on through, and their records there dropped.
  if (existsSync(legacy.retired)) {
    const releases = existsSync(path.join(legacy.retired, "Contents"))
      ? []
      : await readdir(legacy.retired)
    await Promise.all(
      releases.map(async (release) => {
        const from = path.join(legacy.retired, release, path.basename(bundle))
        if (existsSync(from) && !existsSync(retiredOf(release))) {
          await mkdir(path.dirname(retiredOf(release)), { recursive: true })
          await rename(from, retiredOf(release))
        }
        await unregister([from])
      }),
    )
    await rm(legacy.retired, { recursive: true, force: true })
  }
  if (existsSync(legacy.staged)) {
    await unregister([legacy.staged])
    await rm(legacy.staged, { recursive: true, force: true })
  }
  if (!existsSync(retired)) {
    return
  }
  const all = await readdir(retired)
  await Promise.all(
    all
      .filter((release) => !inUse.has(release))
      .map(async (release) => {
        await unregister([retiredOf(release)])
        await rm(path.join(retired, release), { recursive: true, force: true })
      }),
  )
}

/**
 * Elsewhere: the release's binary and provider runtime, as scripts/install-host.sh lays them out
 * (`switch`, and `provider-runtime` naming `provider-runtimes/<release>/provider-runtime`).
 */
const bin = path.dirname(process.execPath)
const runtimes = path.join(bin, "provider-runtimes")

/** Elsewhere: the release's build fetched, checked by its SHA-256 and unpacked beside this one. */
const stageArchive = async (url: string, release: string, want: string) => {
  const into = path.join(runtimes, release)
  const archive = path.join(runtimes, `.${release}.tar.gz`)
  await mkdir(runtimes, { recursive: true })
  const got = await fetchBuild(url, release, archive)
  if (got !== want) {
    await rm(archive, { force: true })
    throw new Error(`Its SHA-256 is ${got}, not the ${want} the core said`)
  }
  await rm(into, { recursive: true, force: true })
  await mkdir(into, { recursive: true })
  const unpacked = await run(["tar", "-xzf", archive, "-C", into])
  await rm(archive, { force: true })
  if (unpacked.code !== 0) {
    throw new Error(`The build didn't unpack: ${unpacked.err.trim()}`)
  }
}

/** Elsewhere: a staged build in place of the running one; the runtimes of other releases go. */
const swapArchive = async (release: string) => {
  const link = path.join(bin, "provider-runtime.new")
  await rm(link, { force: true })
  await symlink(path.join("provider-runtimes", release, "provider-runtime"), link)
  await rename(link, path.join(bin, "provider-runtime"))
  // Renamed over the running binary, which keeps its own until it exits.
  await rename(path.join(runtimes, release, "switch"), path.join(bin, "switch"))
  const all = await readdir(runtimes)
  await Promise.all(
    all
      .filter((other) => other !== release)
      .map(async (other) => {
        await rm(path.join(runtimes, other), { recursive: true, force: true })
      }),
  )
}

const swapRelease = oneSwap(process.platform === "darwin" ? swapBundle : swapArchive)

/** The release being staged, or staged: one asked for again waits on the same. */
let staged: { readonly release: string; readonly ready: Promise<void> } | null = null
/**
 * A release that failed to come in, not tried again until the host restarts. One whose download
 * the core cut off isn't: the next link to the core takes it again.
 */
let failed: string | null = null

/**
 * A release's build for this host, if it should take it: its SHA-256, or null for a signed bundle.
 * A Mac takes the signed bundle; elsewhere, an archive by its SHA-256.
 */
const wanted = (release: string | null, builds: Readonly<Record<string, string | null>>) => {
  const want = builds[TARGET]
  return RELEASE === null ||
    release === null ||
    release === RELEASE ||
    release === failed ||
    want === undefined ||
    (want === null) !== (process.platform === "darwin")
    ? null
    : { want }
}

const stage = async (url: string, release: string, want: string | null) => {
  if (staged?.release !== release) {
    staged = {
      release,
      ready: want === null ? stageBundle(url, release) : stageArchive(url, release, want),
    }
  }
  await staged.ready
  // A bundle staged and since gone (the folder removed under this run): fetched again, not swapped.
  if (want === null && swapped !== release && !existsSync(freshOf(release))) {
    console.warn(
      `The staged bundle for ${release} is gone from ${freshOf(release)}: fetching it again`,
    )
    staged = { release, ready: stageBundle(url, release) }
    await staged.ready
  }
}

/** A release staged, or staged now, then swapped in: true once it's in place, to exit. */
const take = (url: string, release: string, want: string | null) =>
  Effect.tryPromise(async () => {
    try {
      await stage(url, release, want)
    } catch (error) {
      if (!(error instanceof UnreachedError)) {
        throw error
      }
      staged = null
      return false
    }
    await swapRelease(release)
    return true
  }).pipe(
    Effect.tap((taken) =>
      taken
        ? Effect.void
        : Effect.logWarning(
            `Couldn't download ${release}: staying on ${RELEASE} until the core is back`,
          ),
    ),
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        failed = release
        staged = null
      }).pipe(
        Effect.andThen(Effect.logWarning(`Couldn't take ${release}: staying on ${RELEASE}`, cause)),
        Effect.as(false),
      ),
    ),
  )

/** The core's release in place of this one when they differ: true once it's swapped in, to exit. */
export const takeRelease = (url: string, m: Release) =>
  Effect.gen(function* taking() {
    if (m.release === null || m.release === RELEASE || m.release === failed) {
      return false
    }
    const build = wanted(m.release, m.builds)
    if (build === null) {
      yield* Effect.logWarning(
        `The core runs ${m.release}, with no ${TARGET} build: staying on ${RELEASE}`,
      )
      return false
    }
    yield* Effect.logInfo(`The core runs ${m.release}: taking it in place of ${RELEASE}`)
    return yield* take(url, m.release, build.want)
  })

/**
 * A fetch ahead's end: "staged", or "unreached" when the core stayed away through every retry. That
 * isn't an error yet: the release is taken again when the core is back (takeRelease, or `now`),
 * and only that one failing files it. Any other failure is the build's and goes up.
 */
export const fetchedAhead = async (fetching: () => Promise<void>) => {
  try {
    await fetching()
    return "staged" as const
  } catch (error) {
    if (error instanceof UnreachedError) {
      return "unreached" as const
    }
    throw error
  }
}

/**
 * The release coming next: fetched and checked ahead; once it's going in (`now`), one this host
 * holds is swapped in, true, to exit in the deploy's pause.
 */
export const takeNext = (url: string, m: Next) =>
  Effect.gen(function* coming() {
    const build = wanted(m.release, m.builds)
    if (build === null) {
      return false
    }
    if (m.now) {
      if (staged?.release !== m.release) {
        return false
      }
      yield* Effect.logInfo(`${m.release} is going in: swapping it in for ${RELEASE}`)
      return yield* take(url, m.release, build.want)
    }
    yield* Effect.logInfo(`${m.release} is coming: fetching it ahead`)
    yield* Effect.forkDetach(
      Effect.tryPromise(
        async () =>
          await fetchedAhead(async () => {
            await stage(url, m.release, build.want)
          }),
      ).pipe(
        Effect.tap((outcome) =>
          outcome === "unreached"
            ? Effect.logInfo(`Couldn't fetch ${m.release} ahead: the core didn't answer`)
            : Effect.void,
        ),
        Effect.tap((outcome) =>
          Effect.sync(() => {
            if (outcome === "unreached" && staged?.release === m.release) {
              staged = null
            }
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            if (staged?.release === m.release) {
              staged = null
            }
          }).pipe(Effect.andThen(Effect.logWarning(`Couldn't fetch ${m.release} ahead`, cause))),
        ),
      ),
    )
    return false
  })

/**
 * How a deploy's landing went (scripts/ship.sh, `POST /deployed`): times in epoch ms on the core's
 * machine, steps in seconds. Its downtime is servedAt − stoppedAt; its hosts were back at
 * relinkedAt (null when they weren't within the wait). measures.ts reads each against the deploys
 * before it.
 */
const landing = {
  release: Schema.String,
  previous: Schema.NullOr(Schema.String),
  /** The core's machine. */
  machine: Schema.String,
  /** When its ship began, on the machine that ships. */
  shippedAt: Schema.NullOr(Schema.Number),
  /** The live core stopped (turns paused before it). */
  stoppedAt: Schema.Number,
  /** The new core served its snapshot. */
  servedAt: Schema.Number,
  /** The swap's steps: stopped, checkpointed, held or backed up, installed and prepared, started. */
  steps: Schema.Record(Schema.String, Schema.Number),
  /** The canary's: its brain prepared and warmed, and how soon it served after its start. */
  canary: Schema.NullOr(Schema.Record(Schema.String, Schema.Number)),
  /** Turns the swap paused. */
  paused: Schema.Number,
  /** Its hold while the user used Switch: seconds held, what held it (null: nothing), why it went. */
  held: Schema.optionalKey(
    Schema.Struct({ held: Schema.Number, on: Schema.NullOr(Schema.String), went: Schema.String }),
  ),
}

export const decodeLanded = Schema.decodeUnknownOption(Schema.Struct(landing))

export const DeployLanded = defineEvent(
  "deploy.landed",
  1,
  Schema.Struct({
    ...landing,
    /** Hosts the core before it had, and how many linked again within the wait. */
    hosts: Schema.Number,
    linked: Schema.Number,
    relinkedAt: Schema.NullOr(Schema.Number),
  }),
)

/**
 * The desktop app published to its update feed (scripts/ship.sh, `POST /app-published`): the release
 * it was built from and the feed's version. What a wait on an app update expects on.
 */
export const appPublished = { release: Schema.String, version: Schema.String }

export const decodeAppPublished = Schema.decodeUnknownOption(Schema.Struct(appPublished))

export const DeployAppPublished = defineEvent(
  "deploy.app_published",
  1,
  Schema.Struct(appPublished),
)

export const releaseConfig = {
  events: [DeployLanded, DeployAppPublished],
  projections: [],
  commands: [],
}
