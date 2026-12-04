// `switch sb`: the parts of Switchboard's `sb` that old appendages still call, over the core's HTTP
// port, printing what `sb` printed so they read it as they did. A host puts it on a shimmed
// extension's PATH as `sb`, with SWITCH_CORE and its SWITCH_TOKEN set; anywhere else on the machine
// (a turn's shell), it reaches the core the machine's config names, as its host, with the host's
// credential. Blobs, requests (an extension's tool), the few queries they ask, whoami, notify and
// cp; asks and waits aren't in Switch.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import { saved } from "./paired.ts"

const dir = process.env.SWITCH_DIR ?? path.join(homedir(), ".switch")

/** The core in this machine's config, else none: the core is here. */
const configured = () => {
  const file = process.env.SWITCH_CONFIG ?? path.join(dir, "config.json")
  try {
    const said: unknown = JSON.parse(readFileSync(file, "utf-8"))
    return isRecord(said) && typeof said.core === "string" ? said.core : null
  } catch {
    return null
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const core = process.env.SWITCH_CORE ?? configured() ?? "http://127.0.0.1:4871"
// An extension's own, else this machine's host's for that core; on the core's machine, none.
const token = process.env.SWITCH_TOKEN ?? saved(dir, core) ?? undefined
const instance = process.env.SB_INSTANCE ?? "sb@local"
const [extension = "sb", here = "local"] = instance.split("@")
const machine = process.env.SWITCH_MACHINE ?? here

class FailedError extends Error {
  override readonly name = "FailedError"
}

// The extension's own credential, which its host gave it.
const at = (pathname: string) => {
  const url = new URL(pathname, core)
  if (token !== undefined) {
    url.searchParams.set("token", token)
  }
  return url.toString()
}

const pretty = (v: unknown) => {
  process.stdout.write(`${JSON.stringify(v, null, 2)}\n`)
}
const line = (v: unknown) => {
  process.stdout.write(`${JSON.stringify(v)}\n`)
}

/** `--name value` flags and the words around them. */
const parse = (args: readonly string[]) => {
  const flags = new Map<string, string>()
  const words: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? ""
    if (a.startsWith("-") && a.length > 1) {
      flags.set(a.replace(/^-+/u, ""), args[i + 1] ?? "")
      i += 1
    } else {
      words.push(a)
    }
  }
  return { flags, words }
}

const seconds = (said: string | undefined, fallback: number) => {
  const n = Number((said ?? "").replace(/s$/u, ""))
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const hashOf = (ref: string) => ref.replace(/^sha256:/u, "")

const putBytes = async (body: Blob, type: string) => {
  const res = await fetch(at("/blobs"), {
    method: "PUT",
    headers: { "Content-Type": type || "application/octet-stream" },
    body,
  })
  const said: unknown = await res.json().catch(() => ({}))
  if (!res.ok || !isRecord(said) || typeof said.hash !== "string") {
    throw new FailedError(
      `blob put: ${isRecord(said) && typeof said.error === "string" ? said.error : res.status}`,
    )
  }
  return { blob: `sha256:${said.hash}`, bytes: Number(said.bytes) }
}

const blob = async (args: readonly string[]) => {
  const [verb, ...rest] = args
  const { flags, words } = parse(rest)
  if (verb === "put") {
    const file = words[0] ?? ""
    if (!existsSync(file)) {
      throw new FailedError(`blob put: no file ${file}`)
    }
    const type = flags.get("type")
    const stored = await putBytes(Bun.file(file), type ?? "")
    pretty({ blob: stored.blob, ...(type !== undefined && { type }), bytes: stored.bytes })
    return
  }
  if (verb === "get") {
    const res = await fetch(at(`/blobs/${hashOf(words[0] ?? "")}`))
    if (!res.ok) {
      throw new FailedError(`blob get: ${res.status === 404 ? "gone" : res.status}`)
    }
    const out = flags.get("o") ?? flags.get("output")
    if (out === undefined) {
      process.stdout.write(new Uint8Array(await res.arrayBuffer()))
    } else {
      mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
      await Bun.write(out, res)
    }
    return
  }
  throw new FailedError(`blob ${verb ?? ""}: put or get`)
}

/** An appendage's action as an extension's tool: Chrome's on a Mac is the browser extension's `act`. */
const toolOf = (target: string, action: string) => {
  const [name = "", on = "local"] = target.split("@")
  const mac = on === "local" ? machine : on
  if (name === "macos" && action === "browser") {
    return { app: "browser", tool: "act" }
  }
  if (name === "macos") {
    return { app: `macos-${mac}`, tool: action }
  }
  return { app: name, tool: action }
}

interface Content {
  readonly type?: string
  readonly text?: string
  readonly data?: string
  readonly mimeType?: string
}

const contentOf = (v: unknown): Content[] =>
  Array.isArray(v)
    ? v.filter(isRecord).map((c) => ({
        ...(typeof c.type === "string" && { type: c.type }),
        ...(typeof c.text === "string" && { text: c.text }),
        ...(typeof c.data === "string" && { data: c.data }),
        ...(typeof c.mimeType === "string" && { mimeType: c.mimeType }),
      }))
    : []

const call = async (app: string, tool: string, args: unknown, timeout: number) => {
  const res = await fetch(at(`/widgets/${app}/${tool}`), {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify(args ?? {}),
    signal: AbortSignal.timeout(timeout * 1000),
  })
  const said: unknown = await res.json().catch(() => ({}))
  return isRecord(said) ? said : {}
}

const jsonOr = (text: string): unknown => {
  try {
    const v: unknown = JSON.parse(text)
    return typeof v === "object" && v !== null ? v : text
  } catch {
    return text
  }
}

/** The machine an instance (`macos@<machine>`, `<machine>`) is on; `local` is this one. */
const machineOf = (who: string) => {
  const on = who.split("@").at(-1) ?? "local"
  return on === "" || on === "local" ? machine : on
}

// On the other Mac, run by its macos extension: the core at its own SWITCH_URL, with its own
// SWITCH_TOKEN, as this machine's address and credential for the core may not reach it from there.
// A shell's `~/…` as its home, then what it holds: a folder as a gzipped tar of it, a file as is.
const SEND = [
  'case $SRC in "~/"*) SRC="$HOME/$(printf %s "$SRC" | cut -c3-)" ;; esac',
  'if [ ! -e "$SRC" ]; then echo "no file $SRC" >&2; exit 2; fi',
  'kind=file; [ -d "$SRC" ] && kind=folder',
  'if [ $kind = folder ]; then tar czf - -C "$(dirname "$SRC")" "$(basename "$SRC")"; else cat "$SRC"; fi |',
  'curl -fsS -T - -H "Content-Type: application/octet-stream" -H "Authorization: Bearer $SWITCH_TOKEN" "$SWITCH_URL$BLOB" &&',
  "printf '\\n%s\\n' \"$kind\"",
].join("\n")

const RECEIVE = [
  'case $DEST in "~/"*) DEST="$HOME/$(printf %s "$DEST" | cut -c3-)" ;; esac',
  'get() { curl -fsS -H "Authorization: Bearer $SWITCH_TOKEN" "$SWITCH_URL$BLOB" "$@"; }',
  'if [ "$KIND" = folder ]; then mkdir -p "$DEST" && get | tar xzf - -C "$DEST" --strip-components 1',
  'else mkdir -p "$(dirname "$DEST")" && get -o "$DEST.part" && mv -f "$DEST.part" "$DEST"; fi',
].join("\n")

const ran = (result: Record<string, unknown>, what: string) => {
  const done = isRecord(result.structuredContent) ? result.structuredContent : {}
  if (result.isError === true || done.code !== 0) {
    const said = typeof done.stderr === "string" ? done.stderr.trim() : ""
    throw new FailedError(
      `${what}: ${
        said ||
        contentOf(result.content)
          .map((c) => c.text)
          .join(" ") ||
        "didn't run"
      }`,
    )
  }
  return typeof done.stdout === "string" ? done.stdout : ""
}

/**
 * Old Switchboard's `transfer_file`: a file or folder (`path`) on the Mac `from` names, to `dest` on
 * the machine `to` names (this one by default), through the core's blobs. Each end runs here when
 * it's this machine, else as a command on that Mac (`macos_exec`), as `cp` does.
 */
const transfer = async (from: string, given: unknown, timeout: number) => {
  const args = isRecord(given) ? given : {}
  const source = typeof args.path === "string" ? args.path : ""
  if (source === "") {
    throw new FailedError("transfer_file: give path")
  }
  const dest = typeof args.dest === "string" && args.dest !== "" ? args.dest : source
  const sender = machineOf(from)
  const receiver = machineOf(typeof args.to === "string" ? args.to : "local")
  let sent = ""
  let kind = "file"
  if (sender === machine) {
    const local = source.replace(/^~(?=\/)/u, homedir())
    if (!existsSync(local)) {
      throw new FailedError(`transfer_file: no file ${source} on ${machine}`)
    }
    let body: Blob = Bun.file(local)
    if (statSync(local).isDirectory()) {
      kind = "folder"
      const tar = Bun.spawn(["tar", "czf", "-", "-C", path.dirname(local), path.basename(local)])
      body = await new Response(tar.stdout).blob()
    }
    const stored = await putBytes(body, "")
    sent = stored.blob
  } else {
    const out = ran(
      await call(
        `macos-${sender}`,
        "exec",
        { command: SEND, env: { SRC: source, BLOB: "/blobs" }, timeout_s: timeout },
        timeout,
      ),
      `transfer_file from ${sender}`,
    )
    const [json = "", said = "file"] = out.trim().split("\n")
    const stored: unknown = JSON.parse(json)
    if (!isRecord(stored) || typeof stored.hash !== "string") {
      throw new FailedError(`transfer_file: ${sender} didn't store ${source}`)
    }
    sent = `sha256:${stored.hash}`
    kind = said.trim()
  }
  const fetched = `/blobs/${hashOf(sent)}`
  if (receiver === machine) {
    const local = dest.replace(/^~(?=\/)/u, homedir())
    const res = await fetch(at(fetched))
    if (!res.ok) {
      throw new FailedError(`transfer_file: blob ${sent} ${res.status}`)
    }
    if (kind === "folder") {
      mkdirSync(local, { recursive: true })
      const untar = Bun.spawn(["tar", "xzf", "-", "-C", local, "--strip-components", "1"], {
        stdin: await res.blob(),
      })
      if ((await untar.exited) !== 0) {
        throw new FailedError(`transfer_file: couldn't unpack ${source} at ${dest}`)
      }
    } else {
      mkdirSync(path.dirname(local), { recursive: true })
      await Bun.write(`${local}.part`, res)
      renameSync(`${local}.part`, local)
    }
  } else {
    ran(
      await call(
        `macos-${receiver}`,
        "exec",
        { command: RECEIVE, env: { DEST: dest, BLOB: fetched, KIND: kind }, timeout_s: timeout },
        timeout,
      ),
      `transfer_file to ${receiver}`,
    )
  }
  return { written: { path: dest, kind, machine: receiver }, blob: sent }
}

const request = async (args: readonly string[]) => {
  const { flags, words } = parse(args)
  const [target = "", action = ""] = words
  const { app, tool } = toolOf(target, action)
  const started = Date.now()
  const given: unknown = JSON.parse(flags.get("args") ?? "{}")
  if (tool === "transfer_file" && app.startsWith("macos-")) {
    pretty({
      ok: true,
      output: await transfer(target, given, seconds(flags.get("timeout"), 600)),
      error: null,
      duration_ms: Date.now() - started,
    })
    return
  }
  const result = await call(app, tool, given, seconds(flags.get("timeout"), 600))
  const content = contentOf(result.content)
  const text = content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n")
  const ok = result.isError !== true
  const images = await Promise.all(
    content
      .filter((x) => x.type === "image" && x.data !== undefined)
      .map(async (c) => {
        const type = c.mimeType ?? "image/png"
        const stored = await putBytes(new Blob([Buffer.from(c.data ?? "", "base64")]), type)
        return { blob: stored.blob, type }
      }),
  )
  const value = result.structuredContent ?? jsonOr(text)
  const output = images.length > 0 ? { text, output: value, images } : value
  pretty({
    ok,
    output: ok ? output : null,
    error: ok ? null : text || `No tool ${app}_${tool}`,
    duration_ms: Date.now() - started,
  })
  if (!ok) {
    process.exitCode = 1
  }
}

const query = async (args: readonly string[]) => {
  const q = args.join(" ")
  const res = await fetch(at("/query"), {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ q, source: extension }),
  })
  const said: unknown = await res.json().catch(() => ({}))
  if (!res.ok || !isRecord(said)) {
    throw new FailedError(
      `query: ${isRecord(said) && typeof said.error === "string" ? said.error : res.status}`,
    )
  }
  line(said)
}

const whoami = () => {
  pretty({
    instance,
    source: extension,
    scopes: { read: ["**"], write: ["**"] },
    oauth_callback: null,
  })
}

const notify = async (args: readonly string[]) => {
  const { flags, words } = parse(args)
  const result = await call(
    "iphone",
    "notify",
    { title: flags.get("title") ?? extension, body: words.join(" ") },
    60,
  )
  if (result.isError === true) {
    throw new FailedError("notify: didn't go")
  }
  pretty({ notified: ["iphone"], ids: [] })
}

/** To `<machine>:<path>` or `macos@<machine>:<path>`: here, a copy; another Mac fetches it. */
const cp = async (args: readonly string[]) => {
  const { words } = parse(args)
  const [from = "", to = ""] = words
  const colon = to.indexOf(":")
  const where = colon === -1 ? "local" : (to.slice(0, colon).split("@").at(-1) ?? "local")
  const dest = colon === -1 ? to : to.slice(colon + 1)
  if (!existsSync(from)) {
    throw new FailedError(`cp: no file ${from}`)
  }
  const folder = statSync(from).isDirectory()
  const bytes = folder ? 0 : statSync(from).size
  if (where === "local" || where === machine) {
    mkdirSync(path.dirname(dest), { recursive: true })
    cpSync(from, dest, { recursive: true })
    line({ from, to, kind: folder ? "folder" : "file", bytes })
    return
  }
  if (folder) {
    throw new FailedError("cp: a folder to another machine isn't in Switch")
  }
  const stored = await putBytes(Bun.file(from), "")
  // That Mac fetches it from the core, over the tailnet.
  const result = await call(
    `macos-${where}`,
    "exec",
    {
      command: RECEIVE,
      env: { DEST: dest, BLOB: `/blobs/${hashOf(stored.blob)}`, KIND: "file" },
      timeout_s: 900,
    },
    900,
  )
  const done = isRecord(result.structuredContent) ? result.structuredContent : {}
  if (result.isError === true || done.code !== 0) {
    throw new FailedError(`cp: ${typeof done.stderr === "string" ? done.stderr : "didn't copy"}`)
  }
  line({ from, to, kind: "file", bytes, blob: stored.blob })
}

const wait = async (args: readonly string[]) => {
  const { flags } = parse(args)
  process.stderr.write("sb wait: asks aren't in Switch; still open\n")
  await Bun.sleep(seconds(flags.get("timeout"), 3600) * 1000)
  process.exitCode = 2
}

const commands: Readonly<Record<string, (args: readonly string[]) => Promise<void> | void>> = {
  blob,
  request,
  query,
  whoami,
  notify,
  cp,
  wait,
}

export const sb = async (args: readonly string[]) => {
  const [name = "", ...rest] = args
  const run = commands[name]
  try {
    if (run === undefined) {
      throw new FailedError(`${name}: not in Switch`)
    }
    await run(rest)
  } catch (error) {
    process.stderr.write(`sb ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
