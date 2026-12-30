// The files an upload names, as paths on this Mac: one here as it is, one on another Mac
// (`<machine>:<path>`) brought here through the core's blobs for as long as the upload takes.
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, hostname, tmpdir } from "node:os"
import path from "node:path"

import { CallerError } from "./caller-error.ts"
import { isJson } from "./chrome.ts"

/** The longest one file may take to come from another Mac: a tool answers within ten minutes. */
const BRING_S = 540

const HERE = process.env.SWITCH_MACHINE ?? hostname().split(".")[0] ?? ""

/** Run on the other Mac by its macos extension's exec: stores the file in the core, which says its hash. */
const SEND = [
  'case $SRC in "~/"*) SRC="$HOME/$(printf %s "$SRC" | cut -c3-)" ;; esac',
  'if [ ! -f "$SRC" ]; then echo "no file" >&2; exit 2; fi',
  'curl -fsS -T "$SRC" -H "Content-Type: application/octet-stream" -H "Authorization: Bearer $SWITCH_TOKEN" "$SWITCH_URL/blobs?replaceable=1"',
].join("\n")

export const expand = (p: string) => (p.startsWith("~") ? path.join(homedir(), p.slice(1)) : p)

const core = async (at: string, init: RequestInit = {}) =>
  await fetch(new URL(at, process.env.SWITCH_URL ?? "http://127.0.0.1:4871"), {
    signal: AbortSignal.timeout((BRING_S + 30) * 1000),
    ...init,
    headers: {
      "content-type": "application/json",
      ...(process.env.SWITCH_TOKEN !== undefined && {
        authorization: `Bearer ${process.env.SWITCH_TOKEN}`,
      }),
    },
  })

const textOf = (result: unknown) => {
  const content = isJson(result) && Array.isArray(result.content) ? result.content : []
  const first: unknown = content[0]
  return isJson(first) && typeof first.text === "string" ? first.text : ""
}

/** What a caller is told when a machine isn't a Mac Switch reaches: the names that are. */
const unknownMac = (machine: string, said: string) => {
  const macs = [...said.matchAll(/\bmacos-(?<name>[\w.-]+)/gu)]
    .map((m) => m.groups?.name ?? "")
    .filter((name) => name !== "" && name !== machine)
  return `No Mac named ${machine} to bring a file from${macs.length > 0 ? `; there's ${[...new Set(macs)].join(", ")}` : ""}`
}

/** Has another Mac store a file in the core: its hash there. */
const stored = async (machine: string, file: string) => {
  const res = await core(`/widgets/macos-${machine}/exec`, {
    method: "POST",
    body: JSON.stringify({ command: SEND, env: { SRC: file }, timeout_s: BRING_S }),
  })
  const result: unknown = await res.json().catch(() => null)
  const text = textOf(result)
  if (text.startsWith("No app")) {
    throw new CallerError(unknownMac(machine, text))
  }
  const ran = isJson(result) && isJson(result.structuredContent) ? result.structuredContent : {}
  if (ran.code === 2) {
    throw new CallerError(`No file at ${file} on ${machine}`)
  }
  const said: unknown =
    ran.code === 0 && typeof ran.stdout === "string" ? JSON.parse(ran.stdout) : null
  if (!isJson(said) || typeof said.hash !== "string") {
    const why = typeof ran.stderr === "string" ? ran.stderr.trim() : text
    throw new Error(`Couldn't bring ${file} from ${machine}: ${why || res.status}`)
  }
  return said.hash
}

/** Brings another Mac's file into `dir`; the core's copy goes once it's here. */
const bring = async (machine: string, file: string, dir: string) => {
  const hash = await stored(machine, file)
  try {
    const res = await core(`/blobs/${hash}`)
    if (!res.ok) {
      throw new Error(`Couldn't bring ${file} from ${machine}: the core answered ${res.status}`)
    }
    const here = path.join(dir, path.basename(file))
    await Bun.write(here, res)
    return here
  } finally {
    await core(`/blobs/${hash}`, { method: "DELETE" }).catch(() => null)
  }
}

const REMOTE = /^(?<machine>[a-z\d][\w.-]*):(?<file>[~/].*)$/iu

/** One file as given, on this Mac; `room` makes a folder for one brought here. */
const onThisMac = async (given: string, room: () => string) => {
  const { machine, file } = REMOTE.exec(given)?.groups ?? {}
  if (machine !== undefined && file !== undefined && machine !== HERE) {
    return await bring(machine, file, room())
  }
  const full = path.resolve(expand(file ?? given))
  if (!(await Bun.file(full).exists())) {
    throw new CallerError(
      `No file at ${given} on ${HERE}, where the browser is (one on another Mac is <machine>:<path>)`,
    )
  }
  return full
}

/** Runs `work` with the files given as paths on this Mac, in their order; what was brought here goes after. */
export const withFiles = async <A>(
  given: readonly string[],
  work: (paths: string[]) => Promise<A>,
): Promise<A> => {
  const rooms: string[] = []
  const room = () => {
    const dir = mkdtempSync(path.join(tmpdir(), "switch-upload-"))
    rooms.push(dir)
    return dir
  }
  try {
    const paths: string[] = []
    for (const one of given) {
      paths.push(await onThisMac(one, room))
    }
    return await work(paths)
  } finally {
    for (const dir of rooms) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
