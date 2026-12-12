// npm's web sign-in, finished on this machine: a session npm opens (`/-/v1/login`) lasts only
// minutes, so the link the user keeps is this extension's own address, which opens a fresh one the
// moment it's tapped and waits on it here. Once they approve it in their browser (a phone's will
// do), npm's token goes in this machine's ~/.npmrc, for publishing from here. Never printed.
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

/** npm's registry; SWITCH_NPM_REGISTRY stands in for it in tests. */
export const registry = () => process.env.SWITCH_NPM_REGISTRY ?? "https://registry.npmjs.org"
const TOKEN_LINE = "//registry.npmjs.org/:_authToken="

/** A sign-in npm opened: where the user approves it, and where its token comes once they do. */
export interface Session {
  readonly loginUrl: string
  readonly doneUrl: string
  readonly at: number
}

/**
 * Who asks npm, the same on opening a sign-in and on asking after it. Seen Dec 12: a sign-in this
 * extension opened answered "waiting" to it and 403 forbidden to another client asking after it, so
 * only the one that opens a sign-in follows it.
 */
export const AGENT = "npm/11 switch-ext-npm"

/** A sign-in's id, as its login and done addresses both carry it. */
export const idOf = (session: Session) => session.loginUrl.split("/").pop() ?? ""

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null

/** Opens a web sign-in at npm. */
export const open = async (at = registry()): Promise<Session> => {
  const r = await fetch(`${at}/-/v1/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "npm-auth-type": "web",
      "npm-command": "login",
      "user-agent": AGENT,
    },
    body: "{}",
  })
  const body: unknown = await r.json().catch(() => null)
  if (
    !r.ok ||
    !isRecord(body) ||
    typeof body.loginUrl !== "string" ||
    typeof body.doneUrl !== "string"
  ) {
    throw new Error(`npm didn't open a sign-in (${r.status})`)
  }
  return { loginUrl: body.loginUrl, doneUrl: body.doneUrl, at: Date.now() }
}

/** What npm says of a sign-in now: its token, still waiting (and how long to), or gone. */
export type Done =
  | { readonly kind: "token"; readonly token: string }
  | { readonly kind: "waiting"; readonly ms: number }
  | { readonly kind: "gone"; readonly status: number }

export const done = async (session: Session): Promise<Done> => {
  const r = await fetch(session.doneUrl, {
    headers: { "npm-command": "login", "user-agent": AGENT },
  })
  if (r.status === 202) {
    const after = Number(r.headers.get("retry-after") ?? 5)
    return {
      kind: "waiting",
      ms: Math.min(Math.max(Number.isFinite(after) ? after : 5, 1), 60) * 1000,
    }
  }
  const body: unknown = r.ok ? await r.json().catch(() => null) : null
  if (r.ok && isRecord(body) && typeof body.token === "string" && body.token !== "") {
    return { kind: "token", token: body.token }
  }
  // An expired or used session answers 404: an expected end, the next tap opens a fresh one.
  return { kind: "gone", status: r.status }
}

/** Whom `token` signs in as, null when npm takes it for no one. */
export const whoami = async (token: string, at = registry()): Promise<string | null> => {
  const r = await fetch(`${at}/-/whoami`, { headers: { authorization: `Bearer ${token}` } })
  const body: unknown = r.ok ? await r.json().catch(() => null) : null
  return isRecord(body) && typeof body.username === "string" ? body.username : null
}

/** This machine's npm config file. */
export const npmrc = (home = process.env.HOME ?? homedir()) => path.join(home, ".npmrc")

/** The registry token `file` holds, null when none. */
export const tokenIn = (file: string): string | null => {
  if (!existsSync(file)) {
    return null
  }
  const line = readFileSync(file, "utf-8")
    .split("\n")
    .find((l) => l.startsWith(TOKEN_LINE))
  return line === undefined ? null : line.slice(TOKEN_LINE.length).trim() || null
}

/** `text` (an npmrc's) with its registry token `token` instead, every other line kept. */
export const withToken = (text: string, token: string) =>
  `${[...text.split("\n").filter((l) => l !== "" && !l.startsWith(TOKEN_LINE)), TOKEN_LINE + token].join("\n")}\n`
