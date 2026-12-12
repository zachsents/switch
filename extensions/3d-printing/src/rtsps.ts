// The camera of an X1, H2 or P2S printer: RTSP over TLS on port 322 (self-signed), H.264 at
// /streaming/live/1, user bblp, the access code as password. Port 322 opens only while "LAN Only
// Liveview" is on in the printer's settings. These printers don't serve the P1/A1 JPEG stream on
// port 6000: they answer its login with a short reply and close.
//
// Each frame is one ffmpeg pull: connect, decode the first picture, write it as one JPEG, exit. The
// URL with the access code goes to ffmpeg on stdin as a one-entry ffconcat list, so it's never in a
// process listing, and ffmpeg's error output is scrubbed of it before it's kept or logged.
//
// ffmpeg never dials the printer itself: it connects to a loopback port this process relays to the
// camera (`relayTo`), TLS and all, so the LAN connection is always this process's own. On a Mac,
// Local Network privacy judges a connection by the process responsible for it, and judged ffmpeg's
// by the host binary's Mach-O UUID, which is stock bun's, an app it couldn't find ("Could not find
// bundle ID or display name for app: (bundleID: bun ...)"): for hours on Dec 12 every pull from one
// run of this extension failed "No route to host" while a connection from this process itself, from
// nc it spawned and from a launchd job all reached the same camera (printers.camera_unreachable).
import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import net from "node:net"

import type { Connection } from "./config.ts"

export const RTSPS_PORT = 322
/** One pull gives up after this long. */
export const PULL_MS = 15_000
/** Pulls start at most this often. */
export const PULL_EVERY_MS = 1000
const MAX_FRAME = 4_000_000

/** Models whose camera is RTSPS on 322, not the JPEG stream on 6000. */
export const RTSPS_MODELS: ReadonlySet<string> = new Set([
  "X1",
  "X1C",
  "X1E",
  "H2C",
  "H2D",
  "H2S",
  "P2S",
])

export const ffmpegPath = () =>
  Bun.which("ffmpeg") ??
  ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => existsSync(p)) ??
  "ffmpeg"

export const streamUrl = (c: Connection, port = RTSPS_PORT) =>
  `rtsps://bblp:${encodeURIComponent(c.accessCode)}@${c.host}:${port}/streaming/live/1`

/** The one-entry ffconcat list ffmpeg reads from stdin: the stream, over TCP, TLS unverified. */
export const concatList = (c: Connection, port = RTSPS_PORT) =>
  [
    "ffconcat version 1.0",
    `file '${streamUrl(c, port).replaceAll("'", String.raw`'\''`)}'`,
    "option rtsp_transport tcp",
    "option tls_verify 0",
    "",
  ].join("\n")

/** ffmpeg's arguments: nothing secret, the list comes on stdin. */
export const pullArgs = () => [
  "-hide_banner",
  "-loglevel",
  "error",
  "-f",
  "concat",
  "-safe",
  "0",
  "-protocol_whitelist",
  "pipe,rtsp,rtsps,tcp,tls,udp,rtp,crypto",
  "-i",
  "pipe:0",
  "-frames:v",
  "1",
  "-f",
  "image2pipe",
  "-c:v",
  "mjpeg",
  "-q:v",
  "4",
  "pipe:1",
]

/** Text with the access code and any URL's user info taken out. */
export const scrub = (text: string, accessCode: string) => {
  let out = text.replaceAll(/(?<scheme>rtsps?:\/\/)[^@\s/']*@/giu, "$<scheme>")
  for (const secret of new Set([accessCode, encodeURIComponent(accessCode)])) {
    if (secret !== "") {
      out = out.replaceAll(secret, "***")
    }
  }
  return out
}

/** The last line ffmpeg said, scrubbed, as a problem worth showing. */
export const problemOf = (stderr: string, accessCode: string, fallback: string) => {
  const lines = scrub(stderr, accessCode)
    .split("\n")
    .map((l) => l.replace(/^\[[^\]]*\]\s*/u, "").trim())
    .filter((l) => l !== "")
  const refused = lines.find((l) => /connection refused/iu.test(l))
  if (refused !== undefined) {
    return `Camera port ${RTSPS_PORT} is closed; turn on LAN Only Liveview on the printer`
  }
  const auth = lines.find((l) => /401|unauthori[sz]ed/iu.test(l))
  if (auth !== undefined) {
    return "Camera refused the access code"
  }
  const why = lines.find((l) => !/^error opening input|^impossible to open/iu.test(l))
  return why === undefined ? fallback : `Camera: ${why}`
}

/** A running ffmpeg as a pull sees it; tests give their own. */
export interface Child {
  /** Writes text to its stdin and closes it. */
  readonly input: (text: string) => void
  readonly onOut: (f: (chunk: Buffer) => void) => void
  readonly onErr: (f: (chunk: Buffer) => void) => void
  readonly onClose: (f: (code: number | null) => void) => void
  readonly onError: (f: (error: Error) => void) => void
  readonly kill: () => void
}
export type Spawner = (cmd: string, args: readonly string[]) => Child

const realSpawn: Spawner = (cmd, args) => {
  const child = spawn(cmd, [...args], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, AV_LOG_FORCE_NOCOLOR: "1" },
  })
  // ffmpeg can exit before it reads its list; close says why, so a broken pipe is no crash.
  child.stdin.on("error", () => {
    /* empty */
  })
  return {
    input: (text) => {
      child.stdin.end(text)
    },
    onOut: (f) => {
      child.stdout.on("data", f)
    },
    onErr: (f) => {
      child.stderr.on("data", f)
    },
    onClose: (f) => {
      child.on("close", f)
    },
    onError: (f) => {
      child.on("error", f)
    },
    kill: () => {
      child.kill()
    },
  }
}

const isJpeg = (b: Buffer) => b.length > 4 && b[0] === 0xff && b[1] === 0xd8

export class PullError extends Error {
  override readonly name = "PullError"
}

/** The words ffmpeg would say for a connection that failed with `code`, so problems read the same. */
const REASONS: Readonly<Record<string, string>> = {
  ECONNREFUSED: "Connection refused",
  EHOSTUNREACH: "No route to host",
  EHOSTDOWN: "Host is down",
  ENETUNREACH: "Network is unreachable",
  ETIMEDOUT: "Operation timed out",
  ECONNRESET: "Connection reset by peer",
  EPERM: "Operation not permitted",
}

/** A loopback port whose one connection this process carries to `host:port`. */
export interface Relay {
  readonly port: number
  /** How this process's own connection to the camera failed, as ffmpeg would say it, if it did. */
  readonly problem: () => string | undefined
  readonly close: () => void
}

/**
 * Listens on a loopback port and carries the first connection to it (ffmpeg's) to `host:port` from
 * this process, both ways, byte for byte. Later connections are refused; `close` ends it all.
 */
export const relayTo = async (host: string, port: number): Promise<Relay> => {
  const sockets = new Set<net.Socket>()
  let problem: string | undefined
  let taken = false
  const server = net.createServer((local) => {
    sockets.add(local)
    if (taken) {
      local.destroy()
      return
    }
    taken = true
    server.close()
    const remote = net.connect({ host, port })
    sockets.add(remote)
    remote.setNoDelay(true)
    local.setNoDelay(true)
    remote.on("error", (error: NodeJS.ErrnoException) => {
      problem ??= `Connection to tcp://${host}:${port} failed: ${REASONS[error.code ?? ""] ?? error.message}`
      local.destroy()
    })
    local.on("error", () => {
      remote.destroy()
    })
    remote.on("close", () => {
      local.end()
    })
    local.on("close", () => {
      remote.destroy()
    })
    local.pipe(remote)
    remote.pipe(local)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  return {
    port: typeof address === "object" && address !== null ? address.port : 0,
    problem: () => problem,
    close: () => {
      server.close()
      for (const s of sockets) {
        s.destroy()
      }
    },
  }
}

/** One JPEG from the stream now, or a PullError with a scrubbed reason. */
export const pullFrame = async (
  c: Connection,
  signal: AbortSignal,
  options: {
    readonly spawner?: Spawner
    readonly timeoutMs?: number
    readonly ffmpeg?: string
    readonly port?: number
  } = {},
): Promise<Buffer> => {
  let relay: Relay
  try {
    relay = await relayTo(c.host, options.port ?? RTSPS_PORT)
  } catch (error) {
    throw new PullError(`Camera: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    return await pullThrough(c, relay, signal, options)
  } finally {
    relay.close()
  }
}

/** ffmpeg's pull, its connection carried to the camera by `relay`. */
const pullThrough = async (
  c: Connection,
  relay: Relay,
  signal: AbortSignal,
  options: { readonly spawner?: Spawner; readonly timeoutMs?: number; readonly ffmpeg?: string },
): Promise<Buffer> => {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>()
  const child = (options.spawner ?? realSpawn)(options.ffmpeg ?? ffmpegPath(), pullArgs())
  const out: Buffer[] = []
  let size = 0
  let err = ""
  /** What went wrong: this process's own connection's failure first, it's the real one. */
  const why = (fallback: string) => {
    const own = relay.problem()
    return problemOf(own ?? err, c.accessCode, fallback)
  }
  let settled = false
  const finish = (result: Buffer | PullError) => {
    if (settled) {
      return
    }
    settled = true
    clearTimeout(timer)
    signal.removeEventListener("abort", onAbort)
    if (result instanceof PullError) {
      reject(result)
    } else {
      resolve(result)
    }
  }
  const onAbort = () => {
    child.kill()
    finish(new PullError("Camera closed"))
  }
  const timer = setTimeout(() => {
    child.kill()
    finish(new PullError(why("Camera timed out")))
  }, options.timeoutMs ?? PULL_MS)
  signal.addEventListener("abort", onAbort)
  child.onOut((chunk) => {
    size += chunk.length
    if (size > MAX_FRAME) {
      child.kill()
      finish(new PullError("Bad camera stream"))
      return
    }
    out.push(chunk)
  })
  child.onErr((chunk) => {
    err = (err + chunk.toString("utf-8")).slice(-4000)
  })
  child.onError((failure) => {
    finish(new PullError(scrub(`Camera: ${failure.message}`, c.accessCode)))
  })
  child.onClose((code) => {
    const jpeg = Buffer.concat(out)
    if (code === 0 && isJpeg(jpeg)) {
      finish(jpeg)
    } else {
      finish(new PullError(why(code === 0 ? "Bad camera stream" : "No picture")))
    }
  })
  child.input(concatList({ ...c, host: "127.0.0.1" }, relay.port))
  if (signal.aborted) {
    onAbort()
  }
  return await promise
}
