// The words in a picture, and the picture with some of them filled, for Switch's redaction (its
// brain's redact.ts): Vision through a small Swift helper (pictures-source.ts), the picture through
// its stdin and back on its stdout, so none is written here. This Mac offers them to the core
// (`redactions/pictures`), which matches the words and names the boxes to fill.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Schema } from "effect"
import { Host } from "switch-ext-kit"

import { source as swiftSource } from "./pictures-source.ts"

const version = createHash("sha256").update(swiftSource).digest("hex").slice(0, 12)
let built: Promise<string> | null = null

const build = async () => {
  const dir = path.join(homedir(), ".switch", "bin")
  const out = path.join(dir, `pictures-${version}`)
  if (existsSync(out)) {
    return out
  }
  mkdirSync(dir, { recursive: true })
  const src = path.join(tmpdir(), `switch-pictures-${version}.swift`)
  writeFileSync(src, swiftSource)
  const proc = Bun.spawn(["swiftc", "-O", src, "-o", out], { stdout: "ignore", stderr: "pipe" })
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
  if (code !== 0) {
    throw new Error(`Couldn't build the picture reader: ${err.slice(0, 500)}`)
  }
  return out
}

const helper = async () => {
  built ??= build()
  try {
    return await built
  } catch (error) {
    built = null
    throw error
  }
}

/** How long a picture may take; one that takes longer is stopped and fails, so none is left running. */
const DEADLINE_MS = 60_000
/** How long an accurate read may take before a fast one reads instead (warm, it takes under a second). */
export const ACCURATE_MS = 8000
/** How long loading the accurate reader may take, its model compiled for the Neural Engine. */
const WARM_MS = 300_000
/** How long after the accurate reader failed to load it's tried again. */
const RETRY_MS = 120_000

const spawn = async (args: readonly string[], picture?: Uint8Array) => {
  const proc = Bun.spawn([await helper(), ...args], {
    stdin: picture ?? "ignore",
    stdout: "pipe",
    stderr: "ignore",
  })
  const out = new Response(proc.stdout).bytes()
  return {
    proc,
    done: Promise.all([proc.exited, out]).then(([code, bytes]) => ({ ok: code === 0, out: bytes })),
  }
}

const run = async (args: readonly string[], picture?: Uint8Array, deadline = DEADLINE_MS) => {
  const { proc, done } = await spawn(args, picture)
  let late = false
  const timer = setTimeout(() => {
    late = true
    proc.kill("SIGKILL")
  }, deadline)
  const result = await done
  clearTimeout(timer)
  if (late) {
    throw new Error(`The picture reader didn't finish in ${deadline / 1000} s`)
  }
  return result
}

export const Read = Schema.Struct({
  width: Schema.Finite,
  height: Schema.Finite,
  lines: Schema.Array(
    Schema.Struct({
      text: Schema.String,
      /** Each word's UTF-16 start and end in `text`, and its box: x, y, w, h of the picture. */
      words: Schema.Array(Schema.Array(Schema.Finite)),
    }),
  ),
  /** Which of Vision's readers read it: accurate, else fast (on the CPU) and why not accurate. */
  mode: Schema.Literals(["accurate", "fast"]),
  slow: Schema.optional(Schema.String),
})
const decodeRead = Schema.decodeUnknownSync(Schema.fromJsonString(Read))
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
)

const failed = (out: Uint8Array) => {
  const said = decodeError(new TextDecoder().decode(out))
  return new Error(said._tag === "Some" ? said.value.error : "The picture reader failed")
}

/**
 * Whether Vision's accurate reader is loaded: its model is compiled for the Neural Engine on first
 * use, which can take minutes or fail (macOS's ANECompilerService), and a read waiting on that holds
 * every read behind it. Until it's loaded, pictures are read fast instead, and it's loaded apart.
 */
type Accurate =
  | { readonly state: "ready" }
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly at: number; readonly why: string }
let accurate: Accurate = { state: "ready" }

/** Waits out a load (a late read's, else `warm`'s), and marks the reader by how it ended. */
const loading = async (
  done: Promise<{ ok: boolean; out: Uint8Array }>,
  proc: { kill: (signal: "SIGKILL") => void },
) => {
  accurate = { state: "loading" }
  const timer = setTimeout(() => {
    proc.kill("SIGKILL")
  }, WARM_MS)
  try {
    const { ok, out } = await done
    accurate = ok
      ? { state: "ready" }
      : { state: "failed", at: Date.now(), why: failed(out).message }
  } catch (error) {
    accurate = { state: "failed", at: Date.now(), why: String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** Loads the accurate reader apart, unless it's loaded or loading (at the start, and after a failure). */
export const warm = async () => {
  if (accurate.state === "loading") {
    return
  }
  accurate = { state: "loading" }
  try {
    const { proc, done } = await spawn(["warm"])
    void loading(done, proc)
  } catch (error) {
    accurate = { state: "failed", at: Date.now(), why: String(error) }
  }
}

/** Whether the accurate reader is loaded, loading or failed. */
export const accurateState = () => accurate.state

const fast = async (picture: Uint8Array, slow: string) => {
  const { ok, out } = await run(["read", "fast"], picture)
  if (!ok) {
    throw failed(out)
  }
  return { ...decodeRead(new TextDecoder().decode(out)), slow }
}

/**
 * Its lines of text, each with its words' places: Vision's accurate reader when it's loaded and
 * answers within ACCURATE_MS, else its fast one, with `mode` saying which read it and `slow` why.
 */
export const readText = async (picture: Uint8Array) => {
  if (accurate.state === "failed" && Date.now() - accurate.at >= RETRY_MS) {
    void warm()
  }
  if (accurate.state === "loading") {
    return await fast(picture, "Vision's accurate text reader is still loading")
  }
  if (accurate.state === "failed") {
    return await fast(picture, accurate.why)
  }
  const { proc, done } = await spawn(["read"], picture)
  const stop = new AbortController()
  // Stopped once the read answers, by which time the race is over.
  const late = sleep(ACCURATE_MS, "late" as const, { signal: stop.signal }).catch(
    () => "late" as const,
  )
  const first = await Promise.race([done, late])
  stop.abort()
  if (first === "late") {
    // Its model wasn't loaded: this read goes on loading it, apart.
    void loading(done, proc)
    return await fast(
      picture,
      `Vision's accurate text reader didn't answer in ${ACCURATE_MS / 1000} s`,
    )
  }
  if (!first.ok) {
    const why = failed(first.out).message
    if (why.includes("didn't load")) {
      accurate = { state: "failed", at: Date.now(), why }
    }
    return await fast(picture, why)
  }
  return decodeRead(new TextDecoder().decode(first.out))
}

/** The picture with `boxes` filled solid. */
export const fillBoxes = async (picture: Uint8Array, boxes: readonly (readonly number[])[]) => {
  const { ok, out } = await run(["fill", JSON.stringify(boxes)], picture)
  if (!ok) {
    throw failed(out)
  }
  return out
}

/** This Mac reads pictures for the core's redaction, by these tools. */
export const offerPictures = (machine: string) =>
  Effect.gen(function* offering() {
    const host = yield* Host
    yield* host.request(
      "redactions/pictures",
      { read: "picture_text", fill: "picture_fill", machine },
      Schema.Unknown,
    )
  }).pipe(Effect.ignore({ log: "Warn", message: "The core didn't take this Mac's picture reader" }))
