// The iPhone app on one bar of LTE, timed by the app itself (its `client.perf` reports of kind
// `net`): a core of its own on a made-up brain (slow-link-brain.ts), the link (slow-link.ts) in front
// of it, and the app in a simulator, used as SlowLinkTests.swift says, which asks this for what it
// can't do from there. .github/workflows/slow-link.yml runs it on a hosted Mac.
//   bun scripts/slow-link-bench.ts <repository whose core it is> <simulator> <the app's bundle id>
//     <folder for what it finds> -- <the command that runs the test>
import { Database } from "bun:sqlite"
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

import { missed, spaces, tasks } from "./slow-link-brain.ts"
import { PROFILES, slowLink } from "./slow-link.ts"

const split = process.argv.indexOf("--")
const [repo, simulator, bundle, out] = process.argv.slice(2, split)
const command = process.argv.slice(split + 1)
if (
  split === -1 ||
  repo === undefined ||
  simulator === undefined ||
  bundle === undefined ||
  out === undefined ||
  command.length === 0
) {
  throw new Error(
    "usage: bun scripts/slow-link-bench.ts <repository> <simulator> <bundle id> <out> -- <command…>",
  )
}
mkdirSync(out, { recursive: true })

const free = async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  const { port } = server
  await server.stop(true)
  return port ?? 0
}
const CORE = await free()
const LINK = await free()
const core = `http://127.0.0.1:${CORE}`
/** The link's said nothing for this long: what was done is over. */
const QUIET = 4000
const DROP = 8000

const dir = mkdtempSync(path.join(tmpdir(), "slow-link-"))
const brain = path.join(dir, "brain.db")
const env = {
  ...process.env,
  SWITCH_DIR: dir,
  SWITCH_CONFIG: path.join(dir, "config.json"),
  SWITCH_BRAIN: brain,
  SWITCH_HOST: "127.0.0.1",
  SWITCH_PORT: String(CORE),
  SWITCH_MACHINE: "bench",
  SWITCH_CANARY: "true",
}
const run = async (cmd: string[], cwd = repo) => {
  const ended = await Bun.spawn(cmd, { cwd, env, stdout: "ignore", stderr: "inherit" }).exited
  if (ended !== 0) {
    throw new Error(`${cmd.join(" ")} ended ${ended}`)
  }
}

/**
 * The simulator, told to do one thing. A hosted Mac's has stood still at one for good, so what it's at
 * is said as it begins, and two minutes are enough.
 */
const simctl = async (...args: string[]) => {
  const from = performance.now()
  console.log(`     simctl ${args.join(" ")}`)
  const ended = await Bun.spawn(["xcrun", "simctl", ...args], {
    stdout: "ignore",
    stderr: "inherit",
    timeout: 120_000,
  }).exited
  const took = `${((performance.now() - from) / 1000).toFixed(1)} s`
  if (ended !== 0) {
    throw new Error(`simctl ${args[0]} ended ${ended} after ${took}`)
  }
  console.log(`     took ${took}`)
}

/** Done once `is`, looked at ten times a second for `most` ms. */
const until = async (
  is: () => boolean | Promise<boolean>,
  most: number,
  what: string,
): Promise<void> => {
  if (await is()) {
    return
  }
  if (most <= 0) {
    throw new Error(`${what} took too long`)
  }
  await Bun.sleep(100)
  await until(is, most - 100, what)
}

const answers = async () => {
  try {
    const self = await fetch(`${core}/auth/self`)
    return self.ok
  } catch {
    return false
  }
}

let serving: Bun.Subprocess | null = null
process.on("exit", () => {
  serving?.kill()
  rmSync(dir, { recursive: true, force: true })
})
const start = async () => {
  serving = Bun.spawn(["bun", "packages/core/src/main.ts"], {
    cwd: repo,
    env,
    stdout: Bun.file(path.join(dir, "core.log")),
    stderr: Bun.file(path.join(dir, "core.log")),
  })
  await until(answers, 60_000, "The core's start")
}

const ask = async <T>(
  route: string,
  body: Bun.BodyInit,
  shape: Schema.Codec<T>,
  method = "POST",
) => {
  const response = await fetch(`${core}${route}`, { method, body })
  if (!response.ok) {
    throw new Error(`${route} said ${response.status}`)
  }
  return Schema.decodeUnknownSync(shape)(await response.json())
}

/** Events into the core's log, as a client of it that's on no link sees them happen. */
const happen = async (events: readonly { type: string; payload: unknown }[]) => {
  const { token } = await ask(
    "/auth/mint",
    JSON.stringify({ name: "Bench", kind: "device", scopes: ["client"] }),
    Schema.Struct({ token: Schema.String }),
  )
  const socket = new WebSocket(`ws://127.0.0.1:${CORE}/?source=bench&since=${seqNow()}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const done = Promise.withResolvers<null>()
  const waiting = new Set<string>(events.map(() => crypto.randomUUID()))
  const answer = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({
        type: Schema.String,
        id: Schema.optionalKey(Schema.String),
        reason: Schema.optionalKey(Schema.String),
      }),
    ),
  )
  socket.addEventListener("open", () => {
    for (const [i, id] of [...waiting].entries()) {
      const e = events[i]
      socket.send(JSON.stringify({ type: "emit", id, event: e?.type, payload: e?.payload }))
    }
  })
  socket.addEventListener("message", (m: MessageEvent<string>) => {
    const said = answer(m.data)
    if (said.type === "rejected") {
      done.reject(new Error(`Refused: ${said.reason ?? ""}`))
    }
    if (said.type === "receipt" && waiting.delete(said.id ?? "") && waiting.size === 0) {
      done.resolve(null)
    }
  })
  socket.addEventListener("close", () => {
    done.reject(new Error("The core closed the socket"))
  })
  await done.promise
  socket.close()
}

/** The one value a query of the core's log finds, as `v`. */
const logged = (sql: string, ...given: string[]) => {
  const db = new Database(brain, { readonly: true })
  const got = db.query<{ v: string | number | null }, string[]>(sql).get(...given)
  db.close()
  return got?.v ?? null
}
const seqNow = () => Number(logged("SELECT max(seq) AS v FROM events"))
/** How many messages saying just this the core has. */
const said = (text: string) =>
  Number(
    logged(
      `SELECT count(*) AS v FROM events WHERE type = 'message.posted' AND json_extract(payload, '$.text') = ?`,
      text,
    ),
  )

/** A picture of lines of words, the first `grains` of its pixels grain, which packs to nothing smaller. */
const drawn = (width: number, height: number, grains: number) => {
  const head = 54
  const bitmap = new Uint8Array(head + width * height * 4).fill(250, head)
  const header = new DataView(bitmap.buffer)
  header.setUint16(0, 0x42_4d)
  header.setUint32(2, bitmap.length, true)
  header.setUint32(10, head, true)
  header.setUint32(14, 40, true)
  header.setInt32(18, width, true)
  header.setInt32(22, -height, true)
  header.setUint16(26, 1, true)
  header.setUint16(28, 32, true)
  for (let at = 0; at < grains * 4; at += 1) {
    bitmap[head + at] = Math.floor(Math.random() * 256)
  }
  for (let i = grains; i < width * height; i += 1) {
    const [x, y] = [i % width, Math.trunc(i / width)]
    if (y % 60 < 28 && (Math.trunc(x / 9) * 7 + Math.trunc(y / 60) * 13) % 5 < 2) {
      bitmap.set([90, 40, 40], head + i * 4)
    }
  }
  return new Bun.Image(bitmap)
}

/** A phone's screen, `kb` big or so. */
const screenshot = async (kb: number) =>
  await drawn(1206, 2622, Math.round((kb * 1024) / 3))
    .png()
    .blob()

/**
 * The simulator's own files that are so, read from its disk: a hosted Mac's simctl has stood still at
 * the app's folder and at a photo to put in, and the simulator with it.
 */
const its = (files: string) => {
  const disk = path.join(homedir(), "Library/Developer/CoreSimulator/Devices", simulator, "data")
  return [...new Bun.Glob(files).scanSync(disk)].map((file) => path.join(disk, file))
}

// What the app may see unasked: ahead of the test, while the simulator has nothing else to do.
await simctl("privacy", simulator, "grant", "photos", bundle)
await simctl("privacy", simulator, "grant", "location", bundle)
await run(["bun", path.join(import.meta.dir, "slow-link-brain.ts"), brain])
await run(["bun", "packages/core/src/main.ts", "prepare"])
await start()
const stored = Schema.Struct({ hash: Schema.String, bytes: Schema.Number })
const pictures = await Promise.all(
  [439, 943].map(async (kb, i) => {
    const { hash, bytes } = await ask("/blobs", await screenshot(kb), stored, "PUT")
    return { blob: hash, name: `Screen ${i + 1}.png`, type: "image/png", size: bytes }
  }),
)
await happen([
  {
    type: "message.posted",
    payload: { space: spaces[2]?.id, text: "The two screens", attachments: pictures },
  },
])

const link = slowLink({ listen: LINK, core: CORE }, PROFILES.none)

interface Scene {
  readonly name: string
  readonly from: number
  to: number
  readonly before: { up: number; down: number }
  up: number
  down: number
  /** When the last of it came down, before the app was left. */
  all?: number
  /** What the test timed itself, where the app tells nothing. */
  ms?: number
}
const scenes: Scene[] = []
const landed = new Map<string, number>()
/** What had come down as the app was last launched, or brought back: there's more to come. */
let mark = -1
/** The link carries nothing till then. */
let back = 0
/** Where the app keeps what it last held. */
const kept = () => its("Containers/Data/Application/*/Library/Caches/last.lzfse")
/** What the walk had to leave out, and why. */
const without: string[] = []

const does: Record<string, (of: string) => Promise<string> | string> = {
  /** The link that pairs the app, through the bad link. */
  pair: async () => {
    const { offer } = await ask("/auth/offer", "{}", Schema.Struct({ offer: Schema.String }))
    return `switchboard://pair?core=${encodeURIComponent(`http://127.0.0.1:${LINK}`)}&offer=${offer}`
  },
  /** Whether there's a photo to send: a new simulator comes with some, of a phone's size. */
  photo: () => {
    const photos = its("Media/DCIM/**/*.{JPG,HEIC}")
    const sizes = photos.map((file) => `${path.basename(file)} ${Bun.file(file).size}`)
    console.log(`     its photos: ${sizes.join(", ") || "none"}`)
    if (photos.length > 0) {
      return "in"
    }
    without.push("No photo was sent: the simulator had none.")
    return ""
  },
  /** One bar from here on, its luck the scene's own. */
  begin: (name) => {
    const n = scenes.filter((s) => s.name === name).length + 1
    link.use(PROFILES.bar1)
    link.deal(n * 101 + name.length)
    const { up, down } = link.passed()
    if (/^(?:launch|back)/u.test(name)) {
      mark = down
    }
    scenes.push({ name, from: Date.now(), to: 0, before: { up, down }, up: 0, down: 0 })
    return ""
  },
  /** The app's launched next, outside a scene. */
  anew: () => {
    mark = link.passed().down
    return ""
  },
  took: (ms) => {
    const scene = scenes.at(-1)
    if (scene !== undefined) {
      scene.ms = Number(ms)
    }
    return ""
  },
  /** Once nothing more comes over the link. */
  quiet: async () => {
    const asked = performance.now()
    const over = () => {
      const { down, last } = link.passed()
      return down > mark && performance.now() > Math.max(asked, back, last) + QUIET
    }
    await until(over, 300_000, "Quiet")
    const scene = scenes.at(-1)
    const { down, lastDown } = link.passed()
    if (scene?.to === 0 && down > scene.before.down) {
      scene.all ??= performance.timeOrigin + lastDown
    }
    return ""
  },
  /** The scene's done, the app left: the link's as good as any till the next. */
  end: () => {
    const scene = scenes.at(-1)
    if (scene !== undefined) {
      const { up, down } = link.passed()
      scene.to = Date.now()
      scene.up = up - scene.before.up
      scene.down = down - scene.before.down
    }
    link.use(PROFILES.none)
    const sizes = kept().map((file) => `${Bun.file(file).size} bytes`)
    console.log(`     it kept ${sizes.join(", ") || "nothing"}`)
    return ""
  },
  missed: async () => {
    await happen(missed())
    return ""
  },
  /** How the last thing said in the task the test opens begins. */
  words: () =>
    String(
      logged(
        `SELECT substr(json_extract(payload, '$.text'), 1, 24) AS v FROM events
          WHERE type = 'turn.text' AND json_extract(payload, '$.thread') = ? ORDER BY seq DESC LIMIT 1`,
        tasks[0]?.id ?? "",
      ),
    ),
  /** Once the core has a message that says this, once more than it had. */
  landed: async (text) => {
    await until(() => said(text) > (landed.get(text) ?? 0), 300_000, "The message")
    landed.set(text, said(text))
    return ""
  },
  silence: () => {
    link.silence()
    return ""
  },
  drop: () => {
    back = performance.now() + DROP
    link.drop(DROP)
    return ""
  },
  cut: () => {
    link.cut()
    return ""
  },
  /** As a deploy does. */
  restart: async () => {
    serving?.kill()
    await serving?.exited
    await start()
    return ""
  },
  /** What the app kept of its last run, gone, as on a new phone. */
  forget: () => {
    for (const file of kept()) {
      rmSync(file)
    }
    return ""
  },
}

const bench = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    const act = does[url.pathname.slice(1)]
    console.log(`${(performance.now() / 1000).toFixed(1)} ${url.pathname}${url.search}`)
    if (act === undefined) {
      return new Response("", { status: 404 })
    }
    try {
      return new Response(await act(url.searchParams.get("of") ?? ""))
    } catch (error) {
      console.error(error)
      return new Response(String(error), { status: 500 })
    }
  },
})

const tested = await Bun.spawn(command, {
  env: {
    ...process.env,
    TEST_RUNNER_SLOW_LINK: `http://127.0.0.1:${bench.port}`,
    TEST_RUNNER_APP: bundle,
  },
  stdout: Bun.file(path.join(out, "test.log")),
  stderr: Bun.file(path.join(out, "test.log")),
}).exited

const perf = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.Number,
      data: Schema.Struct({
        records: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
        pictures: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
      }),
    }),
  ),
)
const db = new Database(brain, { readonly: true })
const told: (Readonly<Record<string, unknown>> & { readonly at: number })[] = db
  .query<{ payload: string }, []>(
    `SELECT payload FROM events WHERE type = 'client.perf' AND json_extract(payload, '$.kind') = 'net' ORDER BY seq`,
  )
  .all()
  .flatMap(({ payload }) => {
    const { at, data } = perf(payload)
    return [
      ...data.records.map((r) => ({ ...r, at: typeof r.at === "number" ? r.at : at })),
      ...(data.pictures === undefined ? [] : [{ ...data.pictures, what: "pictures", at }]),
    ]
  })
db.close()

const found = scenes.map((s) => ({
  scene: s.name,
  from: s.from,
  all: s.all,
  up: s.up,
  down: s.down,
  told: [
    ...told.filter((r) => r.at >= s.from - 200 && r.at <= s.to),
    ...(s.ms === undefined ? [] : [{ what: "test", at: s.to, ms: s.ms }]),
  ],
}))
await Bun.write(path.join(out, "found.json"), JSON.stringify(found, null, 2))

/** Which of a scene's records says how long it took, and as what. */
const SAYS: Record<string, readonly [what: string, ...of: string[]]> = {
  "open a task": ["open", "firstMs", "currentMs"],
  "open a space": ["open", "firstMs", "currentMs"],
  pictures: ["pictures", "longestMs"],
  "a picture at full size": ["test", "ms"],
  "a photo, cut off part way": ["test", "ms"],
  send: ["send", "ms"],
  "send in an 8 s drop": ["send", "ms"],
  launch: ["launch", "firstMs", "currentMs"],
  "launch, nothing kept": ["launch", "firstMs", "currentMs"],
  "launch on an ask, nothing kept": ["launch", "firstMs", "currentMs"],
}
const worst = (v: string) => (v === "none" ? Number.POSITIVE_INFINITY : Number(v))
/** Each round's, in thousands, after the middle one: none is worse than any. */
const middle = (all: readonly unknown[], places = 2) => {
  const shown = all.map((v) => (typeof v === "number" ? (v / 1000).toFixed(places) : "none"))
  const sorted = shown.toSorted((a, b) => (worst(a) < worst(b) ? -1 : 1))
  return `${sorted[Math.floor(sorted.length / 2)] ?? ""} (${shown.join(", ")})`
}
const rows = [...new Set(scenes.map((s) => s.name))].map((name) => {
  const [what, first = "", current = ""] = SAYS[name] ?? ["resume", "firstMs", "currentMs"]
  const rounds = found
    .filter((f) => f.scene === name)
    .map((f) => {
      const says = f.told.findLast((r) => r.what === what)
      // Its wait began when the app says it did, if it tells.
      const began = current === "" ? f.from : (says?.at ?? f.from)
      const all = f.all === undefined ? undefined : f.all - began
      return { ...f, first: says?.[first], current: says?.[current], all }
    })
  const cells = [
    middle(rounds.map((r) => r.first)),
    current === "" ? "" : middle(rounds.map((r) => r.current)),
    middle(rounds.map((r) => r.all)),
    ...[rounds.map((r) => r.down), rounds.map((r) => r.up)].map((bytes) => middle(bytes, 0)),
  ]
  return `| ${name} | ${cells.join(" | ")} |`
})
const table = [
  "| On one bar | something to show, or done, s | the core's latest, s | the last of it in, s | KB down | KB up |",
  "| --- | --- | --- | --- | --- | --- |",
  ...rows,
  ...without.map((what) => `\n${what}`),
].join("\n")
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY !== undefined) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
}

process.exit(tested)
