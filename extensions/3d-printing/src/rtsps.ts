// The camera of an X1, H2 or P2S printer: RTSP over TLS on port 322 (self-signed), H.264 at
// /streaming/live/1, user bblp, the access code as password. Port 322 opens only while "LAN Only
// Liveview" is on in the printer's settings. These printers don't serve the P1/A1 JPEG stream on
// port 6000: they answer its login with a short reply and close.
//
// A look is one ffmpeg for as long as it lasts: connect once, decode the keyframes (about one a second),
// write each as a JPEG. The camera must never have two clients: one that stalls sends a new client one
// picture and then nothing, and only recovers once no one is connected. So a session ends only when its
// ffmpeg has exited, and it's killed outright when it won't: an ffmpeg waiting on a silent camera
// ignores SIGTERM. The URL with the access code goes to ffmpeg on stdin as a one-entry ffconcat list, so
// it's never in a process listing, and ffmpeg's error output is scrubbed of it before it's kept or logged.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"

import type { Connection } from "./config.ts"

export const RTSPS_PORT = 322
/** A session gives up after this long without a picture. */
export const SILENT_MS = 15_000
/** How long ffmpeg has to hang up by itself before it's killed. */
const HANG_UP_MS = 1000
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
export const streamArgs = () => [
  "-hide_banner",
  "-loglevel",
  "error",
  // One thread: more hold a picture back until later ones come.
  "-threads",
  "1",
  "-skip_frame",
  "nokey",
  "-f",
  "concat",
  "-safe",
  "0",
  "-protocol_whitelist",
  "pipe,rtsp,rtsps,tcp,tls,udp,rtp,crypto",
  "-i",
  "pipe:0",
  "-fps_mode",
  "passthrough",
  "-f",
  "image2pipe",
  "-c:v",
  "mjpeg",
  "-threads",
  "1",
  "-q:v",
  "4",
  "-flush_packets",
  "1",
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

/** A running ffmpeg as a session sees it; tests give their own. */
export interface Child {
  /** Writes text to its stdin and closes it. */
  readonly input: (text: string) => void
  readonly onOut: (f: (chunk: Buffer) => void) => void
  readonly onErr: (f: (chunk: Buffer) => void) => void
  readonly onClose: (f: (code: number | null) => void) => void
  readonly onError: (f: (error: Error) => void) => void
  readonly kill: (signal: "SIGTERM" | "SIGKILL") => void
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
    kill: (signal) => {
      child.kill(signal)
    },
  }
}

const START = Buffer.from([0xff, 0xd8])
const END = Buffer.from([0xff, 0xd9])

/** The pictures a buffer holds whole, each up to its end marker, and what's left. */
const cut = (buf: Buffer) => {
  const whole: Buffer[] = []
  let from = 0
  let end = buf.indexOf(END)
  while (end !== -1) {
    whole.push(Buffer.from(buf.subarray(from, end + END.length)))
    from = end + END.length
    end = buf.indexOf(END, from)
  }
  return { whole, rest: buf.subarray(from) }
}

export class StreamError extends Error {
  override readonly name = "StreamError"
}

/**
 * Pictures from the camera until `signal` closes it, it goes silent, or ffmpeg ends. Settles only once
 * ffmpeg has exited, so nothing of this session is connected any more: always a rejection, a
 * StreamError with a scrubbed reason.
 */
export const streamFrames = async (
  c: Connection,
  signal: AbortSignal,
  onFrame: (jpeg: Buffer) => void,
  options: {
    readonly spawner?: Spawner
    readonly silentMs?: number
    readonly ffmpeg?: string
    readonly port?: number
  } = {},
): Promise<never> => {
  const { promise, reject } = Promise.withResolvers<never>()
  const child = (options.spawner ?? realSpawn)(options.ffmpeg ?? ffmpegPath(), streamArgs())
  let buf: Buffer = Buffer.alloc(0)
  let err = ""
  /** Why it was hung up on; "" while it runs. */
  let problem = ""
  let killer: ReturnType<typeof setTimeout> | undefined
  const exited = (reason: string) => {
    clearTimeout(silence)
    clearTimeout(killer)
    signal.removeEventListener("abort", onAbort)
    reject(new StreamError(problem || reason))
  }
  const hangUp = (why: string) => {
    if (problem === "") {
      problem = why
      clearTimeout(silence)
      child.kill("SIGTERM")
      killer = setTimeout(() => {
        child.kill("SIGKILL")
      }, HANG_UP_MS)
    }
  }
  const onAbort = () => {
    hangUp("Camera closed")
  }
  const silent = () =>
    setTimeout(() => {
      hangUp(problemOf(err, c.accessCode, "Camera timed out"))
    }, options.silentMs ?? SILENT_MS)
  let silence = silent()
  signal.addEventListener("abort", onAbort)
  child.onOut((chunk) => {
    if (problem !== "") {
      return
    }
    const { whole, rest } = cut(Buffer.concat([buf, chunk]))
    buf = rest
    for (const jpeg of whole) {
      if (!jpeg.subarray(0, START.length).equals(START)) {
        hangUp("Bad camera stream")
        return
      }
      clearTimeout(silence)
      silence = silent()
      onFrame(jpeg)
    }
    if (buf.length > MAX_FRAME) {
      hangUp("Bad camera stream")
    }
  })
  child.onErr((chunk) => {
    err = (err + chunk.toString("utf-8")).slice(-4000)
  })
  child.onError((failure) => {
    exited(scrub(`Camera: ${failure.message}`, c.accessCode))
  })
  child.onClose((code) => {
    exited(problemOf(err, c.accessCode, code === 0 ? "Camera closed" : "No picture"))
  })
  child.input(concatList(c, options.port))
  if (signal.aborted) {
    onAbort()
  }
  return await promise
}
