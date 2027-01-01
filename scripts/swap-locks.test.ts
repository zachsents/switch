// A deploy's swap beside the brain's backups, both run whole in a home of their own, against a core
// that answers here. A swap waited for backup.lock, which one backup.sh has for 9 min to an hour: 14
// swaps of 81 waited that long (Dec 18 to 22), a rollback would have too, and a canary waited 3 min.
// All a swap can't run beside is what holds the brain's WAL: the last swap's own backup, and a
// nightly's copy of the live brain (Dec 14, a swap failed beside one), which gives way to it.
import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const HERE = import.meta.dir
const OLD = "a".repeat(40)
const NEW = "b".repeat(40)
/** The brain's size, and the nightly's pace: its copy takes 6 s, a 4 MB block at a time. */
const BRAIN_MB = 12
const PACE_MIB = "2"
/** How long a swap needs without the person's words, in seconds. */
const GAP = 3
const SLOW = 180_000

/** Waits a minute at most for something to be so. */
const until = async (what: string, is: () => boolean, looks = 1200): Promise<void> => {
  if (is()) {
    return
  }
  if (looks === 0) {
    throw new Error(`Not in a minute: ${what}`)
  }
  await Bun.sleep(50)
  await until(what, is, looks - 1)
}

/** Another process with this lock, until it's let go. */
const holding = async (file: string) => {
  const p = Bun.spawn(
    ["sh", "-c", `. "$0"; lk - "$1" sh -c 'echo held; read -r _'`, path.join(HERE, "os.sh"), file],
    { stdin: "pipe", stdout: "pipe" },
  )
  await p.stdout.getReader().read()
  return async () => {
    await p.stdin.end()
    await p.exited
  }
}

/** A deploy's steps that aren't the swap's, whose own tests or machines have them. */
const STANDINS = `
preflight() { :; }
build() { :; }
canary() { say "canary ran"; }
notarize() { :; }
units() { :; }
app() { :; }
`

/** What the deploy's machine has: a core that runs while its unit is started, and restic. */
const TOOLS = {
  systemctl: `case " $* " in
  *" start "*) echo $$ >"$SWITCH_SHIP_DIR/core.pid" ;;
  *" stop "*) rm -f "$SWITCH_SHIP_DIR/core.pid" ;;
  *" show "*) cat "$SWITCH_SHIP_DIR/core.pid" 2>/dev/null || echo 0 ;;
esac`,
  "systemd-run": `out=/dev/null here=''
while :; do
  case $1 in
    --setenv=*) export "\${1#--setenv=}" ;;
    --scope | --wait) here=1 ;;
    -p) case $2 in StandardOutput=append:*) out=\${2#*append:} ;; esac; shift ;;
    -*) ;;
    *) break ;;
  esac
  shift
done
[ -z "$here" ] || exec "$@"
setsid "$@" >>"$out" 2>&1 </dev/null &`,
  // A core's health: that it runs.
  bun: `[ -f "$SWITCH_SHIP_DIR/core.pid" ]`,
  restic: `case " $* " in
  *" init "*) mkdir -p "$2" && touch "$2/config" ;;
  *" snapshots "*) echo '[]' ;;
  *" backup "*) echo "$*" | sed 's/.*--tag \\([^ ]*\\).*/\\1/' >>"$HOME/offsite" ;;
esac`,
}

/** Migrating the brain is a new build's first write, after the swap's backup has it. */
const CORE = `[ "$1" != prepare ] ||
  sqlite3 -cmd ".timeout 10000" "$SWITCH_SHIP_DIR/brain.db" "INSERT INTO events (type) VALUES ('migrated');"`

const tool = (file: string, body: string) => {
  writeFileSync(file, `#!/bin/sh\n${body}\n`)
  chmodSync(file, 0o755)
}

/** An install at rest, OLD live and NEW built, whose machine provides `provides`. */
const install = (provides: readonly string[] = ["service-only"]) => {
  const home = mkdtempSync(path.join(tmpdir(), "swap-locks-"))
  const at = (...parts: string[]) => path.join(home, ".switch", ...parts)
  const bin = path.join(home, ".local", "bin")
  const tmp = path.join(home, "tmp")
  for (const dir of [bin, tmp, at("src", "scripts"), at("backups")]) {
    mkdirSync(dir, { recursive: true })
  }
  for (const [name, body] of Object.entries(TOOLS)) {
    tool(path.join(bin, name), body)
  }
  const disk = path.join(home, "disk")
  writeFileSync(
    at("deploy.json"),
    JSON.stringify({ hostId: "h", prepared: "actions", backups: disk, backupsSize: "1g" }),
  )
  writeFileSync(at("config.json"), JSON.stringify({ provides }))

  const ship = readFileSync(path.join(HERE, "ship.sh"), "utf-8").replace(
    /\ncase \$\{1:-\} in\n/u,
    (arms) => `${STANDINS}${arms}`,
  )
  for (const dir of [at("src", "scripts"), at("releases", OLD), at("releases", NEW)]) {
    mkdirSync(dir, { recursive: true })
    for (const file of ["os.sh", "backup.sh", "connection-pair.py", "health.ts"]) {
      cpSync(path.join(HERE, file), path.join(dir, file))
    }
    writeFileSync(path.join(dir, "ship.sh"), ship)
    tool(path.join(dir, "switch"), CORE)
  }
  symlinkSync(at("releases", OLD), at("current"))

  const brain = <A>(on: (db: Database) => A) => {
    const db = new Database(at("brain.db"))
    try {
      db.run("PRAGMA busy_timeout = 10000")
      return on(db)
    } finally {
      db.close()
    }
  }
  /** Something the core records as it runs. */
  const event = (payload = "") => {
    brain((db) => db.run("INSERT INTO events (type, payload) VALUES ('noted', ?)", [payload]))
  }
  brain((db) => {
    db.run("PRAGMA journal_mode = WAL")
    db.run("CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT, payload TEXT)")
    db.run("CREATE TABLE threads (thread TEXT, status TEXT)")
    db.run("CREATE TABLE messages (source TEXT, title TEXT, time INTEGER)")
  })
  for (let mb = 0; mb < BRAIN_MB; mb += 1) {
    event("x".repeat(1_048_576))
  }

  const held = (name: string) =>
    Bun.spawnSync(["flock", "-n", at(`${name}.lock`), "true"]).exitCode !== 0

  /** Each pause of the turns: what still held the brain, how long since the person wrote, and
   * whether a backup.sh had finished. */
  const pauses: { held: string[]; quiet: number; backedUp: boolean }[] = []
  /** The brains the core was given to back up. */
  const handed: string[] = []
  const core = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/pause") {
        const wrote = brain((db) =>
          db.query<{ at: number }, []>("SELECT max(time) AS at FROM messages").get(),
        )
        pauses.push({
          held: ["swap-backup", "brain-copy"].filter(held),
          quiet: Date.now() - (wrote?.at ?? 0),
          backedUp: existsSync(at("backup-last")),
        })
      }
      if (url.pathname === "/backup") {
        handed.push(url.searchParams.get("brain") ?? "")
      }
      return new Response(url.pathname === "/deployed" ? "landed" : "0")
    },
  })

  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: tmp,
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_RUNTIME_DIR: tmp,
    SWITCH_DIR: at(),
    SWITCH_SHIP_DIR: at(),
    SWITCH_SHIP_PORT: String(core.port),
    // Never a real core's, should a stand-in be missed.
    SWITCH_SHIP_UNIT: "swap-locks-test.service",
    SWITCH_HOLD_GAP_S: String(GAP),
    SWITCH_HOLD_POLL: "1",
  }
  const start = (command: string[], more: Record<string, string> = {}) => {
    const p = Bun.spawn(command, {
      cwd: at("src"),
      env: { ...env, ...more },
      stdout: "pipe",
      stderr: "pipe",
    })
    let said = ""
    const read = (async () => {
      for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
        said += chunk
      }
    })()
    return {
      said: () => said,
      /** Its exit code and the last it said, or that it was still going after a minute. */
      ended: async () => {
        const how = await Promise.race([p.exited, Bun.sleep(60_000).then(() => "still going")])
        if (typeof how === "number") {
          await read
        }
        return { how, why: typeof how === "number" ? await new Response(p.stderr).text() : "" }
      },
    }
  }

  return {
    at,
    event,
    held,
    pauses,
    handed,
    hold: async (name: string) => await holding(at(`${name}.lock`)),
    /** The person writes, and the core has read it. */
    writes: () => {
      brain((db) => db.run("INSERT INTO messages VALUES ('desktop', 'read', ?)", [Date.now()]))
    },
    live: () => path.basename(readlinkSync(at("current"))),
    ship: (...args: string[]) => start(["sh", at("src", "scripts", "ship.sh"), ...args]),
    /** backup.sh as the core runs it, at the pace its machine gives it. */
    backup: (args: string[], more: Record<string, string> = {}) =>
      start(["flock", "-o", at("backup.lock"), "sh", at("current", "backup.sh"), ...args], {
        SWITCH_BACKUP_MIB: PACE_MIB,
        ...more,
      }),
    /** The live brain's copy under way, a block of it made. */
    copying: () =>
      (statSync(path.join(disk, "snapshots", ".brain.db"), { throwIfNoEntry: false })?.size ?? 0) >
      0,
    /** Holds that copy where it is until it's let go on, however slow the rest is. */
    stopCopy: () => {
      const copy = `${at("brain.db")}$`
      Bun.spawnSync(["pkill", "-STOP", "-f", copy])
      return () => {
        Bun.spawnSync(["pkill", "-CONT", "-f", copy])
      }
    },
    log: () => readFileSync(path.join(home, "state/switch/logs/backup.log"), "utf-8"),
    /** The snapshots counted as good, and their copies in the repository that leaves the machine. */
    snapshots: () => {
      const dir = path.join(disk, "snapshots")
      const names = existsSync(dir) ? readdirSync(dir) : []
      return names.filter((n) => !n.startsWith(".") && !n.endsWith(".partial"))
    },
    offsite: () => {
      const file = path.join(home, "offsite")
      return existsSync(file) ? readFileSync(file, "utf-8").trim().split("\n") : []
    },
    inSnapshot: (name: string, file: string) => path.join(disk, "snapshots", name, file),
    /** The last event in a compressed brain, whole and sound. */
    lastIn: (zst: string) => {
      const out = path.join(tmp, "restored.db")
      const unpacked = Bun.spawnSync(["zstd", "-q", "-d", "-f", zst, "-o", out])
      expect(unpacked.stderr.toString()).toBe("")
      const db = new Database(out, { readonly: true })
      try {
        expect(db.query("PRAGMA quick_check").get()).toEqual({ quick_check: "ok" })
        return db.query<{ seq: number }, []>("SELECT max(seq) AS seq FROM events").get()?.seq
      } finally {
        db.close()
      }
    },
    [Symbol.asyncDispose]: async () => {
      // The watch of the release that went live, and any backup still being made.
      Bun.spawnSync(["pkill", "-f", home])
      await core.stop(true)
      rmSync(home, { recursive: true, force: true })
    },
  }
}

const linux = test.concurrent.skipIf(process.platform !== "linux")

linux(
  "a deploy goes live and has its backup checked beside a running backup, and so does a rollback",
  async () => {
    await using w = install()
    const letGo = await w.hold("backup")
    const ship = w.ship(NEW)
    expect(await ship.ended()).toEqual({ how: 0, why: "" })
    expect(w.live()).toBe(NEW)
    expect(w.pauses.map((p) => p.held)).toEqual([[]])
    await until("the swap's backup was tested and handed to the core", () => w.handed.length === 1)
    // The brain as the old build left it: what the new one wrote since isn't in it.
    expect(w.lastIn(`${w.handed[0] ?? ""}.zst`)).toBe(BRAIN_MB)
    const back = w.ship("rollback", NEW, OLD)
    expect(await back.ended()).toEqual({ how: 0, why: "" })
    expect(w.live()).toBe(OLD)
    expect(w.held("backup")).toBe(true)
    await letGo()
  },
  SLOW,
)

linux(
  "a gap between the person's turns is looked for once the last swap's backup is done",
  async () => {
    await using w = install()
    const letGo = await w.hold("swap-backup")
    const ship = w.ship(NEW)
    await until("the canary ran", () => ship.said().includes("hosts told"))
    await Bun.sleep(2000)
    expect(w.pauses).toEqual([])
    w.writes()
    await letGo()
    expect(await ship.ended()).toEqual({ how: 0, why: "" })
    expect(w.pauses).toHaveLength(1)
    expect(w.pauses[0]?.quiet).toBeGreaterThanOrEqual(GAP * 1000)
  },
  SLOW,
)

linux(
  "a nightly copying the live brain gives way to a swap, then takes that swap's backup",
  async () => {
    await using w = install()
    // The nightly comes due as a deploy waits, its canary done, for the last swap's backup.
    const letGo = await w.hold("swap-backup")
    const ship = w.ship(NEW)
    await until("the deploy waits", () => ship.said().includes("notarized"))
    const nightly = w.backup(["nightly"])
    await until("the nightly copies the brain", w.copying)
    const goOn = w.stopCopy()
    // In the WAL, which the copy's transaction keeps from being folded in.
    w.event()
    await letGo()
    await until("the swap has come", () => w.held("brain"))
    goOn()
    expect(await ship.ended()).toEqual({ how: 0, why: "" })
    expect(w.live()).toBe(NEW)
    expect(w.pauses.map((p) => [p.held, p.backedUp])).toEqual([[[], false]])

    expect(await nightly.ended()).toEqual({ how: 0, why: "" })
    const [name = "", ...others] = w.snapshots()
    expect(name).toEndWith("-nightly")
    expect(others).toEqual([])
    expect(w.offsite()).toEqual([name])
    const brain = w.inSnapshot(name, "files/brain.db.zst")
    const swaps = readdirSync(w.at("backups")).find((f) => f.endsWith(`-${NEW}.db.zst`)) ?? ""
    expect(statSync(brain).ino).toBe(statSync(w.at("backups", swaps)).ino)
    expect(w.lastIn(brain)).toBe(BRAIN_MB + 1)
    expect(readFileSync(w.inSnapshot(name, "manifest"), "utf-8")).toContain(
      `events ${String(BRAIN_MB + 1)}\n`,
    )
  },
  SLOW,
)

linux(
  "a nightly that gave way to a swap with no backup to show copies the brain again",
  async () => {
    await using w = install()
    const nightly = w.backup(["nightly"])
    await until("the nightly copies the brain", w.copying)
    const failed = await w.hold("brain")
    await until("it gave way", () => w.log().includes("gave way"))
    expect(w.snapshots()).toEqual([])
    w.event()
    await failed()
    expect(await nightly.ended()).toEqual({ how: 0, why: "" })
    const [name = ""] = w.snapshots()
    expect(w.offsite()).toEqual([name])
    expect(w.lastIn(w.inSnapshot(name, "files/brain.db.zst"))).toBe(BRAIN_MB + 1)
  },
  SLOW,
)

linux(
  "a swap's backup cut short is a failure, neither handed on nor kept as a snapshot",
  async () => {
    await using w = install()
    expect(await w.ship(NEW).ended()).toEqual({ how: 0, why: "" })
    await until("the swap's backup was tested and handed to the core", () => w.handed.length === 1)
    const brain = w.handed[0] ?? ""
    truncateSync(`${brain}.zst`, Math.floor(statSync(`${brain}.zst`).size / 2))
    const checked = w.ship("backed-up", NEW)
    expect(await checked.ended()).toMatchObject({ how: 1 })
    expect(checked.said()).toContain("FAILED: the swap's backup")
    expect(w.handed).toHaveLength(1)
    const { how, why } = await w.backup([NEW, brain]).ended()
    expect(how).toBe(1)
    expect(why).toContain("damaged")
    expect(w.snapshots()).toEqual([])
    expect(w.offsite()).toEqual([])
    expect(existsSync(w.at("backup-last"))).toBe(false)
  },
  SLOW,
)

linux(
  "a swap that seals the connections has the backups' lock too, and holds up nothing as it waits",
  async () => {
    await using w = install()
    writeFileSync(w.at("seal-connections"), "")
    writeFileSync(
      w.at("src", "scripts", "seal-swap.sh"),
      'flock -n "$1/backup.lock" true || echo held >"$1/sealed"\n',
    )
    const letGo = await w.hold("backup")
    const ship = w.ship(NEW)
    await until("the canary ran", () => ship.said().includes("hosts told"))
    await Bun.sleep(2000)
    expect(w.pauses).toEqual([])
    expect(w.held("brain")).toBe(false)
    await letGo()
    expect(await ship.ended()).toEqual({ how: 0, why: "" })
    expect(readFileSync(w.at("sealed"), "utf-8")).toBe("held\n")
  },
  SLOW,
)

linux(
  "a canary waits for a backup only where backups aren't paced",
  async () => {
    await using w = install([])
    const letGo = await w.hold("backup")
    const ship = w.ship(NEW)
    await Bun.sleep(3000)
    expect(ship.said()).not.toContain("canary ran")
    await letGo()
    expect(await ship.ended()).toEqual({ how: 0, why: "" })
    expect(ship.said()).toContain("canary ran")
  },
  SLOW,
)

linux(
  "the last deploy's tidy leaves the canary that runs beside it alone",
  async () => {
    await using w = install()
    mkdirSync(w.at("canary"))
    expect(await w.ship("tidy").ended()).toEqual({ how: 0, why: "" })
    expect(existsSync(w.at("canary"))).toBe(true)
  },
  SLOW,
)

linux(
  "a backup that waited is skipped once another finished, its deploy's brain gone or not",
  async () => {
    await using w = install()
    const now = Math.floor(Date.now() / 1000)
    const finished = (ago: number) => {
      writeFileSync(w.at("backup-last"), `${String(now - ago)}\n`)
    }
    const gone = w.at("backups", "gone.db")
    finished(60)
    expect(await w.backup([NEW, gone]).ended()).toEqual({ how: 79, why: "" })
    const since = { SWITCH_BACKUP_SINCE: String(now - 120), SWITCH_BACKUP_MIB: "64" }
    expect(await w.backup(["nightly"], since).ended()).toEqual({ how: 79, why: "" })
    expect(w.log().match(/skipped, the last snapshot is 1 min old/gu)).toHaveLength(2)
    expect(w.snapshots()).toEqual([])
    finished(7200)
    expect(await w.backup([NEW, gone]).ended()).toEqual({ how: 1, why: `No brain at ${gone}\n` })
    expect(await w.backup(["nightly"], since).ended()).toEqual({ how: 0, why: "" })
    expect(w.snapshots()).toHaveLength(1)
  },
  SLOW,
)

test("a read gives way once another has its lock, not for a moment's look, and is whole otherwise", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "give-way-"))
  try {
    const file = path.join(dir, "brain.db")
    const way = path.join(dir, "brain.lock")
    const bytes = crypto.getRandomValues(new Uint8Array(65_536))
    writeFileSync(file, Buffer.concat(Array.from({ length: 90 }, () => bytes)))
    const read = async () => {
      const p = Bun.spawn(
        ["sh", "-c", '. "$0"; uncached in "$1"', path.join(HERE, "os.sh"), file],
        { env: { ...process.env, SWITCH_GIVE_WAY: way }, stdout: "pipe" },
      )
      const got = await new Response(p.stdout).bytes()
      return { code: await p.exited, whole: Buffer.from(got).equals(readFileSync(file)) }
    }
    expect(await read()).toEqual({ code: 0, whole: true })
    const letGo = await holding(way)
    expect(await read()).toEqual({ code: 75, whole: false })
    const looked = read()
    await Bun.sleep(300)
    await letGo()
    expect(await looked).toEqual({ code: 0, whole: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
