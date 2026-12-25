// The Chrome extension, as this process reaches it. Chrome (or another Chromium browser) starts the
// relay (relay.ts) as the Chrome extension's native messaging host; the relay says which browser
// started it and passes the browser's messages to this process over a local socket. The extension
// answers the hands' calls (`call`) and sends what its tabs' debugger sessions report (`events`).
// A `{"type":"test-error"}` line on the socket from anything else on this Mac (`nc -U`) has each
// connected Chrome extension throw a test error through its own error reporting.
// Ported from Switchboard's chrome.rs.
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { createServer } from "node:net"
import type { Socket } from "node:net"

import * as paused from "./paused.ts"

/** Where this keeps what Chrome loads: the Chrome extension, the relay and the socket. */
export const HOME = process.env.SWITCH_BROWSER_HOME ?? path.join(homedir(), ".switch", "browser")
export const SOCKET = path.join(HOME, "chrome.sock")
export const EXTENSION = path.join(HOME, "extension")
const HOST = "ax.switch.browser"
const SOURCE = path.join(import.meta.dir, "..", "extension")
const FILES = [
  "manifest.json",
  "background.js",
  "hands.js",
  "icons/icon16.png",
  "icons/icon32.png",
  "icons/icon48.png",
  "icons/icon128.png",
] as const

export type Json = Record<string, unknown>
export const isJson = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown) => (typeof v === "string" ? v : "")

/**
 * The extension's ids: loaded unpacked from the files here (its manifest's key fixes it), and the
 * one the Chrome Web Store gave its listing. The relay answers either.
 */
const IDS = (() => {
  const ids: unknown = JSON.parse(readFileSync(path.join(SOURCE, "ids.json"), "utf-8"))
  const read = (key: string) => (isJson(ids) ? str(ids[key]) : "")
  return { unpacked: read("unpacked"), store: read("store") }
})()
/** The extension's page in the Chrome Web Store, once it's listed there. */
export const STORE_URL = IDS.store ? `https://chromewebstore.google.com/detail/${IDS.store}` : null

/** The extension's name, as its manifest says: what one too old to say its own is called. */
const NAME = (() => {
  const manifest: unknown = JSON.parse(readFileSync(path.join(SOURCE, "manifest.json"), "utf-8"))
  return (isJson(manifest) ? str(manifest.name) : "") || "Switch"
})()

/** A browser the extension can run in: its app's name, bundle id and user data folder. */
export interface Chromium {
  readonly name: string
  readonly bundle: string
  readonly data: string
}

export const CHROMIUM: readonly Chromium[] = [
  { name: "Google Chrome", bundle: "com.google.Chrome", data: "Google/Chrome" },
  { name: "Google Chrome Beta", bundle: "com.google.Chrome.beta", data: "Google/Chrome Beta" },
  {
    name: "Google Chrome Canary",
    bundle: "com.google.Chrome.canary",
    data: "Google/Chrome Canary",
  },
  { name: "Chromium", bundle: "org.chromium.Chromium", data: "Chromium" },
  { name: "Microsoft Edge", bundle: "com.microsoft.edgemac", data: "Microsoft Edge" },
  { name: "Brave Browser", bundle: "com.brave.Browser", data: "BraveSoftware/Brave-Browser" },
  { name: "Vivaldi", bundle: "com.vivaldi.Vivaldi", data: "Vivaldi" },
  { name: "Arc", bundle: "company.thebrowser.Browser", data: "Arc/User Data" },
]

/** The browsers on this Mac that can run the extension. */
const installed = () =>
  CHROMIUM.filter((b) =>
    ["/Applications", path.join(homedir(), "Applications")].some((dir) =>
      existsSync(path.join(dir, `${b.name}.app`)),
    ),
  )

/**
 * The program of the first browser here that runs headless, for a page's picture taken apart from
 * the user's windows (preview.ts); null when there's none. Arc has no headless mode.
 */
export const headlessProgram = (): string | null => {
  for (const b of CHROMIUM.filter((c) => c.bundle !== "company.thebrowser.Browser")) {
    for (const dir of ["/Applications", path.join(homedir(), "Applications")]) {
      const program = path.join(dir, `${b.name}.app`, "Contents", "MacOS", b.name)
      if (existsSync(program)) {
        return program
      }
    }
  }
  return null
}

/** The extension's files, the manifest stamped with a hash of them all as `version_name`. */
const files = () => {
  const read = FILES.map((name) => readFileSync(path.join(SOURCE, name)))
  const hash = createHash("sha256")
  for (const file of read) {
    hash.update(file).update("\0")
  }
  const version = hash.digest("hex").slice(0, 16)
  const [manifest = Buffer.alloc(0), ...rest] = read
  const stamped = Buffer.from(
    manifest.toString("utf-8").replace("{", `{\n  "version_name": "${version}",`),
  )
  return { version, contents: [stamped, ...rest] }
}

const { version, contents } = files()

/**
 * Writes the extension where a browser loads it unpacked, and the relay, and registers the relay
 * as its native messaging host with every browser here that can run it. A loaded extension older
 * than these files reloads itself once it says hello. Returns the browsers it registered with.
 */
export const install = () => {
  for (const [i, name] of FILES.entries()) {
    const file = path.join(EXTENSION, name)
    const bytes = contents[i] ?? Buffer.alloc(0)
    mkdirSync(path.dirname(file), { recursive: true })
    if (!existsSync(file) || !readFileSync(file).equals(bytes)) {
      writeFileSync(file, bytes)
    }
  }
  const relay = path.join(HOME, "relay")
  // The binary running this may be a host compiled with bun, which is bun again with BUN_BE_BUN set.
  const script = `#!/bin/sh\nBUN_BE_BUN=1 exec "${process.execPath}" "${path.join(import.meta.dir, "relay.ts")}" "$@"\n`
  if (!existsSync(relay) || readFileSync(relay, "utf-8") !== script) {
    writeFileSync(relay, script, { mode: 0o755 })
  }
  const host = {
    name: HOST,
    description: "Switch's browser extension",
    path: relay,
    type: "stdio",
    allowed_origins: [IDS.unpacked, IDS.store]
      .filter((id) => id !== "")
      .map((id) => `chrome-extension://${id}/`),
  }
  const browsers = installed()
  for (const b of browsers) {
    const dir = path.join(homedir(), "Library/Application Support", b.data, "NativeMessagingHosts")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, `${HOST}.json`), `${JSON.stringify(host, null, 2)}\n`)
  }
  return browsers
}

/** The browser a relay said started it. */
export interface Browser {
  readonly name: string
  readonly bundle: string
  /** The browser's own process: the copy to drive natively when several run. */
  readonly pid: number | null
}

interface Link {
  readonly socket: Socket
  browser: Browser | null
  /** The release its extension said it is, once it says hello. */
  release: string | null
  rest: string
}

type Listener = (session: string, method: string, params: Json) => void

/** The page in front, as the extension last said. */
export interface Page {
  readonly url: string
  readonly title: string
  /** An agent is driving it, so it being in front isn't the user looking at it. */
  readonly agent: boolean
  /** None of the browser's windows the extension can see is in front. */
  readonly hidden: boolean
}

const pageListeners: ((page: Page) => void)[] = []

/** Follows the page in front. */
export const onPage = (listener: (page: Page) => void) => {
  pageListeners.push(listener)
}

/** Something that went wrong in the Chrome extension, as it said: its page's host only, never the URL. */
export interface ExtensionError {
  /** Where: `worker` (uncaught in its service worker), `console.error` or `console.warn`. */
  readonly source: string
  readonly message: string
  readonly stack: string
  readonly host: string
  /** The Chrome extension's name, as its manifest says. */
  readonly extension: string
  /** Its release (the manifest's version), and the hash of its files when loaded unpacked. */
  readonly version: string
  readonly build: string | null
  readonly browser: string | null
  /** A deliberate one (`test-error`), proving the path. */
  readonly test: boolean
}

const errorListeners: ((error: ExtensionError) => void)[] = []

/** Follows what goes wrong in the Chrome extension. */
export const onError = (listener: (error: ExtensionError) => void) => {
  errorListeners.push(listener)
}

const resumeListeners: ((name: string) => void)[] = []

/** Follows each time a browser macOS had paused is resumed here, by its name. */
export const onResumed = (listener: (name: string) => void) => {
  resumeListeners.push(listener)
}

/** One is resumed at most this often: paused again sooner, this Mac has no memory to run it in. */
const RESUME_EVERY_MS = 10 * 60_000
/** When each browser's process was last resumed here. */
const resumedAt = new Map<number, number>()

/**
 * Resumes a browser macOS has paused (paused.ts) and says when it last was, 0 when it never was.
 * Throws when it stays paused: whatever it's asked then only waits.
 */
const unpause = (b: Browser | null): number => {
  if (b === null || b.pid === null) {
    return 0
  }
  const last = resumedAt.get(b.pid) ?? 0
  if (!paused.isPaused(b.pid)) {
    return last
  }
  const now = Date.now()
  if (now - last < RESUME_EVERY_MS || !paused.resume(b.pid)) {
    throw new Error(`macOS has ${b.name} paused: this Mac is out of memory`)
  }
  resumedAt.set(b.pid, now)
  for (const listener of resumeListeners) {
    listener(b.name)
  }
  return now
}

const links: Link[] = []
const waiting = new Map<string, (reply: Json) => void>()
const listeners: Listener[] = []
let hello: (() => void)[] = []

const newest = () => links.at(-1)

const drop = (link: Link) => {
  const at = links.indexOf(link)
  if (at !== -1) {
    links.splice(at, 1)
  }
}

/** Whether the extension is connected now. */
export const connected = () => links.length > 0

/** Whether the newest connection's extension has said hello, so it has hands. */
export const hasHands = () => typeof newest()?.release === "string"

/** The browser the newest connection is in: where the hands are. */
export const browser = () => newest()?.browser ?? null

/** Follows what the extension's debugger sessions report. */
export const onEvent = (listener: Listener) => {
  listeners.push(listener)
}

const send = (link: Link, message: Json) => {
  link.socket.write(`${JSON.stringify(message)}\n`)
}

const heard = (link: Link, message: Json) => {
  const type = str(message.type)
  if (type === "browser") {
    const pid = typeof message.pid === "number" ? message.pid : null
    link.browser = { name: str(message.name), bundle: str(message.bundle), pid }
  } else if (type === "page") {
    const page: Page = {
      url: str(message.url),
      title: str(message.title),
      agent: message.agent === true,
      hidden: message.hidden === true,
    }
    for (const listener of pageListeners) {
      listener(page)
    }
  } else if (type === "error") {
    const error: ExtensionError = {
      source: str(message.source).slice(0, 40),
      message: str(message.message).slice(0, 500),
      stack: str(message.stack).split("\n").slice(0, 8).join("\n").slice(0, 1500),
      host: str(message.host).slice(0, 200),
      extension: str(message.extension).slice(0, 60) || NAME,
      version: str(message.version).slice(0, 40),
      build: str(message.build).slice(0, 40) || null,
      browser: link.browser?.name ?? null,
      test: message.test === true,
    }
    for (const listener of errorListeners) {
      listener(error)
    }
  } else if (type === "test-error") {
    // Not a relay: whoever asked is answered with how many extensions were asked to throw one.
    drop(link)
    const told = links.filter((l) => l.release !== null)
    for (const l of told) {
      send(l, { type: "test-error" })
    }
    link.socket.end(`${JSON.stringify({ type: "test-error", sent: told.length })}\n`)
  } else if (type === "reply") {
    const id = str(message.id)
    waiting.get(id)?.(message)
    waiting.delete(id)
  } else if (type === "event") {
    const params = isJson(message.params) ? message.params : {}
    for (const listener of listeners) {
      listener(str(message.session), str(message.method), params)
    }
  } else if (type === "hello") {
    link.release = str(message.release)
    if (link.browser !== null) {
      keepHost(link.browser.bundle)
    }
    // An extension loaded unpacked, older than the files just written, reloads itself from them; one
    // from the Chrome Web Store updates from the store.
    if (message.store !== true && message.version !== version) {
      send(link, { type: "reload" })
    }
    const woken = hello
    hello = []
    for (const wake of woken) {
      wake()
    }
  }
}

/** Takes relays' connections for as long as the extension runs. */
export const serve = () => {
  mkdirSync(HOME, { recursive: true })
  rmSync(SOCKET, { force: true })
  const server = createServer((socket) => {
    const link: Link = { socket, browser: null, release: null, rest: "" }
    links.push(link)
    socket.setEncoding("utf-8")
    socket.on("data", (data: string) => {
      const all = (link.rest + data).split("\n")
      link.rest = all.pop() ?? ""
      for (const line of all) {
        try {
          const message: unknown = JSON.parse(line)
          if (isJson(message)) {
            heard(link, message)
          }
        } catch {
          // A torn line: skipped.
        }
      }
    })
    const gone = () => {
      drop(link)
    }
    socket.on("close", gone)
    socket.on("error", gone)
  })
  server.listen(SOCKET)
}

/** A call's reply, or null when none has come in `ms`. */
const within = async (reply: Promise<Json>, ms: number): Promise<Json | null> => {
  const late = Promise.withResolvers<null>()
  const timer = setTimeout(() => {
    late.resolve(null)
  }, ms)
  const first = await Promise.race([reply, late.promise])
  clearTimeout(timer)
  return first
}

/**
 * Runs one of the extension's hands (`open`, `cdp`, `tabs`…) and returns what it gave back. A paused
 * browser is resumed first. One paused with the call in hand still does it once it runs again, so
 * the call's time starts over there: given up on, it would be asked again and done twice.
 */
export const call = async (method: string, params: Json, ms = 30_000): Promise<unknown> => {
  const link = newest()
  if (!link) {
    throw new Error("The Switch extension isn't connected in a browser on this Mac")
  }
  unpause(link.browser)
  const id = randomUUID()
  const answered = Promise.withResolvers<Json>()
  waiting.set(id, answered.resolve)
  send(link, { type: "call", id, method, params })
  let reply = await within(answered.promise, ms)
  try {
    const left = reply === null ? unpause(link.browser) + ms - Date.now() : 0
    if (left > 0) {
      reply = await within(answered.promise, left)
    }
  } finally {
    waiting.delete(id)
  }
  if (reply === null) {
    throw new Error(`The browser didn't answer within ${ms / 1000}s`)
  }
  if (typeof reply.error === "string") {
    throw new TypeError(reply.error)
  }
  return reply.result ?? null
}

/**
 * Whether a process's command line (as `ps -o command=` says it) is `b`'s main process on the
 * user's own profile, the one the extension lives in. A copy on a profile of its own
 * (`--user-data-dir` elsewhere: a test's, a preview's) is the same program by name, but neither
 * has the extension nor makes the user's start: `open -b` hands the request to it instead.
 */
export const ownProfile = (b: Chromium, command: string): boolean => {
  const program = `/${b.name}.app/Contents/MacOS/${b.name}`
  const at = command.indexOf(program)
  if (at === -1) {
    return false
  }
  const rest = command.slice(at + program.length)
  if (rest !== "" && !rest.startsWith(" ")) {
    return false
  }
  // Its flags, each `--name` or `--name=value` (a value may hold spaces: a folder's path).
  const flags = ` ${rest.trim()}`.split(" --").slice(1)
  if (flags.some((f) => f.startsWith("type=") || f === "headless" || f.startsWith("headless="))) {
    return false
  }
  const dir = flags.find((f) => f.startsWith("user-data-dir="))?.slice("user-data-dir=".length)
  if (dir === undefined) {
    return true
  }
  const own = path.join(homedir(), "Library", "Application Support", b.data)
  return path.resolve(dir.replaceAll('"', "")) === own
}

/** Each process on this Mac: its pid and command line. */
const processes = async () => {
  const ps = Bun.spawn(["ps", "-axo", "pid=,command="], { stdout: "pipe", stderr: "ignore" })
  const out = await new Response(ps.stdout).text()
  await ps.exited
  return out.split("\n").map((line) => {
    const [pid = ""] = line.trimStart().split(" ", 1)
    return { pid: Number(pid), command: line.trimStart().slice(pid.length + 1) }
  })
}

/** `b` as it runs on the user's own profile, or null: one up only on another profile isn't it. */
const running = async (b: Chromium): Promise<Browser | null> => {
  const all = await processes()
  const own = all.find((p) => ownProfile(b, p.command))
  return own === undefined ? null : { name: b.name, bundle: b.bundle, pid: own.pid }
}

/** The browser the extension last said hello from, kept across restarts. */
const HOST_FILE = path.join(HOME, "host")

const keepHost = (bundle: string) => {
  try {
    if (!existsSync(HOST_FILE) || readFileSync(HOST_FILE, "utf-8") !== bundle) {
      writeFileSync(HOST_FILE, bundle)
    }
  } catch {
    // Only the heartbeat reads it: it guesses from what's installed without it.
  }
}

const host = () => {
  try {
    const bundle = readFileSync(HOST_FILE, "utf-8").trim()
    return CHROMIUM.find((b) => b.bundle === bundle) ?? null
  } catch {
    return null
  }
}

/** The extension's bridge as the heartbeat says it. */
export interface Bridge {
  /** What's wrong now, or null. */
  readonly failing: string | null
  readonly browser: string | null
  readonly connected: boolean
  /** The browser it should be in is open. */
  readonly open: boolean
  /** Its tabs, when it answered. */
  readonly tabs?: number
}

/** Up this long without the extension's hands before it counts: it connects within a minute. */
const GRACE_MS = 3 * 60_000
let missingSince: number | null = null
/** Calls in a row the browser didn't answer; one is a busy moment, two a failure. */
let unanswered = 0

/**
 * Whether the bridge works: with hands, the browser answers a call (`tabs`, which reads only);
 * without, it's failing only while the browser the extension lives in (else any here that can run
 * it) has been open a few minutes. A closed browser is no failure: reach opens it when needed.
 */
const look = async (): Promise<Bridge> => {
  const b = browser()
  if (hasHands()) {
    missingSince = null
    const name = b?.name ?? null
    try {
      const tabs = await call("tabs", {}, 15_000)
      unanswered = 0
      return {
        failing: null,
        browser: name,
        connected: true,
        open: true,
        ...(Array.isArray(tabs) && { tabs: tabs.length }),
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      unanswered += 1
      return {
        failing: unanswered >= 2 ? `The Switch extension in the browser: ${why}` : null,
        browser: name,
        connected: true,
        open: true,
      }
    }
  }
  unanswered = 0
  const here = installed()
  const known = host()
  const expected = known !== null && here.includes(known) ? [known] : here
  if (expected.length === 0) {
    missingSince = null
    return {
      failing: "No browser on this Mac can run the Switch extension",
      browser: null,
      connected: false,
      open: false,
    }
  }
  const up = await Promise.all(expected.map(async (e) => await running(e)))
  const open = up.find((o) => o !== null) ?? null
  if (open === null) {
    missingSince = null
    return { failing: null, browser: null, connected: connected(), open: false }
  }
  // Paused, it can't connect.
  unpause(open)
  missingSince ??= Date.now()
  const late = Date.now() - missingSince >= GRACE_MS
  const failing = connected()
    ? `The Switch extension in ${open.name} hasn't said hello`
    : `The Switch extension isn't connected in ${open.name}`
  return { failing: late ? failing : null, browser: open.name, connected: connected(), open: true }
}

/** The bridge as `look` finds it; a look that fails is said as what's failing. */
export const bridge = async (): Promise<Bridge> => {
  try {
    return await look()
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error)
    return {
      failing: `Couldn't look at the browser: ${why}`,
      browser: null,
      connected: connected(),
      open: false,
    }
  }
}

/**
 * Makes sure the extension is there to drive a browser: when no browser that can run it is up, the
 * one it last said hello from (or the first here) is started in the background; when one is up
 * with no window, it's asked to reopen one; the extension connects as it comes up.
 */
export const reach = async () => {
  if (hasHands()) {
    return
  }
  const here = installed()
  const [first] = here
  if (!first) {
    throw new Error("No browser on this Mac can run the Switch extension")
  }
  // The browser the extension last said hello from, when it's still here; else the first one.
  const known = host()
  const target = known !== null && here.includes(known) ? known : first
  // It may say hello while `open` is still at it.
  const said = Promise.withResolvers<null>()
  hello.push(() => {
    said.resolve(null)
  })
  const up = await Promise.all(here.map(async (b) => await running(b)))
  const open = up[here.indexOf(target)] ?? up.find((o) => o !== null) ?? null
  // Paused, it answers neither `open` nor its extension.
  unpause(open)
  if (!connected()) {
    // Not running: starts it in the background. Running with every window closed, the profile and
    // the extension with it unload: `open` asks it to reopen, which gives it a window in the
    // background, and the extension starts again with the profile. Not running on the user's
    // profile, it's started anew (`-n`): a copy up on another profile (a test's, a preview's)
    // would otherwise take the request, and the user's never comes back.
    await Bun.spawn(["open", ...(open === null ? ["-n"] : []), "-g", "-b", (open ?? target).bundle])
      .exited
  }
  // Up to 20 s for the browser to come up and connect; a connected extension says hello at once.
  await Promise.race([said.promise, Bun.sleep(20_000)])
  if (hasHands()) {
    return
  }
  if (connected()) {
    throw new Error(
      "The Switch extension is connected but hasn't said hello: reload it in chrome://extensions",
    )
  }
  if (open !== null) {
    throw new Error(
      `${open.name} is open but its Switch extension didn't connect: check it's on in chrome://extensions`,
    )
  }
  throw new Error(
    STORE_URL === null
      ? `The Switch extension isn't loaded in ${first.name}: in chrome://extensions, Developer mode on, Load unpacked, ${EXTENSION}`
      : `The Switch extension isn't installed in ${first.name}: add it from the Chrome Web Store, ${STORE_URL}`,
  )
}
