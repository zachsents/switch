// An ask's live view (Switchboard's portals, its SPEC §11.4): this Mac's screen, streamed as H.264 by
// screen-relay's engine (pinned in package.json) on loopback, for the core to relay to the user's
// own apps. The engine is built here from the package once (with screen-relay-keys.patch: typed
// characters go as the layout's real keystrokes, and input declares a person's activity, which the
// login window waits on before it checks a password), started when a view opens and stopped once none is left. Every view gets a grant of its own, for one connection, which closing it
// revokes; the engine's own token never leaves this process. Opening one to drive brings its
// session's tab to the front first (opened again if it closed, started over if it sat too long:
// held-tabs.ts), since the engine shows the whole screen. Nothing of what it
// shows or what's typed in it passes through here.
//
// The engine listens on loopback only (it takes a stream only for a loopback Host). A core on this
// Mac reaches it there; one on another machine can't, so its views go through a relay of this
// process's own on the address this Mac reaches the core from, which takes only a connection that
// carries a grant open here and passes it to the engine on loopback, frames untouched.
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

import * as chrome from "./chrome.ts"
import { heldTabs } from "./held-tabs.ts"

const PACKAGE = path.resolve(
  path.dirname(Bun.resolveSync("screen-relay", import.meta.dir)),
  "../..",
)
const VERSION = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)(readFileSync(path.join(PACKAGE, "package.json"), "utf-8")).version
const Grant = Schema.Struct({ id: Schema.String, token: Schema.String })
/** What the pinned package's engine is built with: real keystrokes for typed characters. */
const PATCH = path.join(import.meta.dir, "screen-relay-keys.patch")
/** Each package and patch builds an engine of its own, so a changed patch builds anew. */
const BUILD = `${VERSION}-${createHash("sha256").update(readFileSync(PATCH)).digest("hex").slice(0, 12)}`
const DIR = path.join(chrome.HOME, "screen-relay", BUILD)
const ENGINE = path.join(DIR, "relay-engine")
const VIEWER = path.join(DIR, "viewer")
const TOKEN = path.join(chrome.HOME, "screen-relay", "token")
/** Homebrew's, where the engine's libraries (x264, libwebsockets) and pkg-config are. */
const BREW = "/opt/homebrew/bin:/usr/local/bin"
/** A grant lasts this long at most (the engine's own bound). */
const GRANT_S = 3600
/** The engine stops this long after its last view closes. */
const LINGER_MS = 60_000

let building: Promise<unknown> | null = null

/** Builds the engine from the pinned package, in a folder of its own that's gone after. */
const build = async () => {
  if (existsSync(ENGINE)) {
    return
  }
  const work = mkdtempSync(path.join(tmpdir(), "screen-relay-"))
  try {
    for (const part of ["Makefile", "src/engine"]) {
      cpSync(path.join(PACKAGE, part), path.join(work, part), { recursive: true })
    }
    const patch = Bun.spawn(["patch", "-p1", "--forward", "-s", "-i", PATCH], {
      cwd: work,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [patched, said] = await Promise.all([patch.exited, new Response(patch.stdout).text()])
    if (patched !== 0) {
      throw new Error(
        `The screen engine's patch didn't apply to screen-relay ${VERSION}: ${said.trim()}`,
      )
    }
    const make = Bun.spawn(["make", "-j8", "relay-engine"], {
      cwd: work,
      env: { ...process.env, PATH: `${BREW}:${process.env.PATH ?? ""}` },
      stdout: "ignore",
      stderr: "pipe",
    })
    const [code, err] = await Promise.all([make.exited, new Response(make.stderr).text()])
    if (code !== 0) {
      const last = err.trim().split("\n").slice(-3).join(" ")
      throw new Error(
        `Can't build the screen engine (brew install pkgconf x264 libwebsockets): ${last}`,
      )
    }
    mkdirSync(DIR, { recursive: true })
    cpSync(path.join(PACKAGE, "dist/viewer"), VIEWER, { recursive: true })
    renameSync(path.join(work, "relay-engine"), ENGINE)
    // An engine of an earlier package or patch isn't run again.
    for (const kept of readdirSync(path.dirname(DIR))) {
      if (kept !== BUILD && kept !== path.basename(TOKEN)) {
        rmSync(path.join(path.dirname(DIR), kept), { recursive: true, force: true })
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

interface Engine {
  readonly port: number
  readonly token: string
  readonly proc: Bun.Subprocess
  /** The relay for a core on another machine: where it listens. */
  relay?: { readonly host: string; readonly port: number; readonly server: Bun.Server<Pass> }
}

/** One relayed view: the engine's path and the protocols the core offered. */
interface Pass {
  readonly path: string
  readonly protocols: string[]
  up?: WebSocket
  held: (string | Uint8Array<ArrayBuffer>)[]
}

let engine: Engine | null = null
let starting: Promise<Engine> | null = null
/** Each open grant, by its id, with when it runs out and its token. */
const grants = new Map<string, number>()
const tokens = new Map<string, string>()
/** The session each open grant that drives is on. */
const driven = new Map<string, string>()
let linger: Timer | null = null

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const { port } = probe
  void probe.stop(true)
  if (port === undefined) {
    throw new Error("No free port for the screen engine")
  }
  return port
}

const ask = async (e: Engine, method: string, route: string) =>
  await fetch(`http://127.0.0.1:${e.port}${route}`, {
    method,
    headers: { authorization: `Bearer ${e.token}` },
  })

const answers = async (e: Engine) => {
  const up = await ask(e, "GET", "/capabilities").catch(() => null)
  return up?.ok === true
}

/** The engine ended: its views went with it. */
const gone = (e: Engine) => {
  if (engine === e) {
    void e.relay?.server.stop(true)
    engine = null
    grants.clear()
    tokens.clear()
    driven.clear()
  }
}

const start = async (): Promise<Engine> => {
  if (building !== null) {
    await building
  }
  await build()
  const token = randomBytes(32).toString("hex")
  mkdirSync(path.dirname(TOKEN), { recursive: true })
  writeFileSync(TOKEN, token, { mode: 0o600 })
  chmodSync(TOKEN, 0o600)
  const port = freePort()
  const proc = Bun.spawn(
    [
      ENGINE,
      "--bind",
      "127.0.0.1",
      "--port",
      String(port),
      "--token-file",
      TOKEN,
      "--viewer-dir",
      VIEWER,
    ],
    { stdout: "ignore", stderr: "pipe" },
  )
  const said = new Response(proc.stderr).text()
  const e = { port, token, proc }
  void proc.exited.then(() => {
    gone(e)
    return null
  })
  // Up when it answers; gone if it ends first (a permission it lacks says so on stderr).
  for (let i = 0; i < 100; i += 1) {
    if (proc.exitCode !== null) {
      const text = await said
      throw new Error(`The screen engine stopped: ${text.trim().split("\n").slice(-2).join(" ")}`)
    }
    if (await answers(e)) {
      return e
    }
    await Bun.sleep(100)
  }
  proc.kill()
  throw new Error("The screen engine didn't come up")
}

const running = async () => {
  if (engine !== null) {
    return engine
  }
  starting ??= start().finally(() => {
    starting = null
  })
  engine = await starting
  return engine
}

/** Stops the engine once no view is left, after a minute. */
const settle = () => {
  const now = Date.now()
  for (const [id, until] of grants) {
    if (until <= now) {
      grants.delete(id)
      tokens.delete(id)
      driven.delete(id)
    }
  }
  if (linger !== null) {
    clearTimeout(linger)
    linger = null
  }
  if (grants.size > 0) {
    // periodic: not a look, one timer at the next grant's expiry (a TTL), so the engine stops once none
    // is left.
    linger = setTimeout(settle, Math.min(...grants.values()) - now + 1000)
    return
  }
  linger = setTimeout(() => {
    linger = null
    if (grants.size === 0 && engine !== null) {
      void engine.relay?.server.stop(true)
      engine.proc.kill()
      engine = null
    }
  }, LINGER_MS)
}

/** The core this process answers to, as its host and port. */
const core = () => {
  const at = new URL(process.env.SWITCH_URL ?? "http://127.0.0.1:4871")
  const port = Number(at.port) || (at.protocol === "https:" || at.protocol === "wss:" ? 443 : 80)
  return { host: at.hostname.replaceAll(/^\[|\]$/gu, ""), port }
}

const loopback = (host: string) => host === "localhost" || host === "::1" || host.startsWith("127.")

/** This Mac's address on the way to the core: the one its connections to it come from. */
const facing = async (to: { host: string; port: number }) => {
  const socket = connect({ host: to.host, port: to.port })
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(5000) })
    const at = socket.localAddress
    if (at === undefined || at === "") {
      throw new Error("No address toward the core")
    }
    return at.replace(/^::ffff:/u, "")
  } finally {
    socket.destroy()
  }
}

/** The grant a connection's protocols carry (`bearer.<token>`), if one open here has it. */
const granted = (protocols: string[]) => {
  const bearer = protocols.find((p) => p.startsWith("bearer."))?.slice("bearer.".length)
  return bearer !== undefined && bearer !== "" && [...tokens.values()].includes(bearer)
}

/** The relay for a core on another machine, on the address this Mac reaches it from. */
const relayFor = async (e: Engine) => {
  if (e.relay !== undefined) {
    return e.relay
  }
  const host = await facing(core())
  const server = Bun.serve<Pass>({
    hostname: host,
    port: 0,
    fetch: (request, srv) => {
      const url = new URL(request.url)
      const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((p) => p.trim())
        .filter((p) => p !== "")
      if (url.pathname !== "/stream" || !protocols.includes("nsl1") || !granted(protocols)) {
        return new Response("forbidden", { status: 403 })
      }
      const pass: Pass = { path: `${url.pathname}${url.search}`, protocols, held: [] }
      const headers = { "Sec-WebSocket-Protocol": "nsl1" }
      return srv.upgrade(request, { data: pass, headers })
        ? undefined
        : new Response("upgrade", { status: 400 })
    },
    websocket: {
      open: (ws) => {
        const pass = ws.data
        const up = new WebSocket(`ws://127.0.0.1:${e.port}${pass.path}`, pass.protocols)
        up.binaryType = "arraybuffer"
        pass.up = up
        up.addEventListener("open", () => {
          for (const m of pass.held) {
            up.send(m)
          }
          pass.held = []
        })
        up.addEventListener("message", (m: MessageEvent<string | ArrayBuffer>) => {
          ws.send(m.data)
        })
        up.addEventListener("close", (c) => {
          ws.close(c.code >= 3000 && c.code < 5000 ? c.code : 1000, c.reason)
        })
        up.addEventListener("error", () => {
          ws.close(1011, "Can't reach the screen")
        })
      },
      message: (ws, message) => {
        const { up } = ws.data
        const data = typeof message === "string" ? message : new Uint8Array(message)
        if (up?.readyState === WebSocket.OPEN) {
          up.send(data)
        } else {
          ws.data.held.push(data)
        }
      },
      close: (ws) => {
        ws.data.up?.close()
      },
    },
  })
  if (server.port === undefined) {
    void server.stop(true)
    throw new Error("No port for the view's relay")
  }
  e.relay = { host, port: server.port, server }
  return e.relay
}

export interface Opened {
  /** The engine's stream, on loopback here. */
  readonly url: string
  /** Offered as `bearer.<token>` beside `nsl1`: one connection's grant. */
  readonly token: string
  readonly grant: string
}

/**
 * A view of the screen for the core to relay: `watch` only shows it (a card's preview); `control`
 * drives it, with the session's tab brought to the front first.
 */
export const open = async (session: string, scope: "watch" | "control"): Promise<Opened> => {
  if (scope === "control") {
    await chrome.reach()
    settle()
    await heldTabs.view(session, [...driven.values()].includes(session))
  }
  const e = await running()
  const made = await ask(e, "POST", `/grants/${scope}?ttl=${GRANT_S}&connections=1`)
  if (!made.ok) {
    throw new Error(`The screen engine refused a view (${made.status})`)
  }
  const g = Schema.decodeUnknownSync(Grant)(await made.json())
  grants.set(g.id, Date.now() + GRANT_S * 1000)
  tokens.set(g.id, g.token)
  if (scope === "control") {
    driven.set(g.id, session)
  }
  settle()
  const query = scope === "watch" ? "?view=1" : "?take=1"
  if (!loopback(core().host)) {
    const r = await relayFor(e)
    const host = r.host.includes(":") ? `[${r.host}]` : r.host
    return { url: `ws://${host}:${r.port}/stream${query}`, token: g.token, grant: g.id }
  }
  return {
    url: `ws://127.0.0.1:${e.port}/stream${query}`,
    token: g.token,
    grant: g.id,
  }
}

/** Ends a view: its grant is revoked, which closes its connection. */
export const close = async (grant: string) => {
  tokens.delete(grant)
  const session = driven.get(grant)
  if (session !== undefined) {
    driven.delete(grant)
    heldTabs.use(session)
  }
  if (!grants.delete(grant)) {
    return
  }
  const e = engine
  if (e !== null) {
    await ask(e, "DELETE", `/grants/${encodeURIComponent(grant)}`).catch(() => null)
  }
  settle()
}

/** Builds the engine ahead of the first view, so it doesn't wait on a compile. */
export const prepare = () => {
  building ??= build()
    .catch(() => null)
    .finally(() => {
      building = null
    })
}
