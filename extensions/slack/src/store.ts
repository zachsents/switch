// What the extension keeps in its folder: each connected workspace with its two tokens
// (workspaces.json, readable by its owner alone), and how far each was read (state.json).
import { readFileSync } from "node:fs"

import { writeFileAtomic } from "switch-ext-kit"

import { isRec, parse, rec, str } from "./json.ts"

const WORKSPACES = "workspaces.json"
const STATE = "state.json"
/** How many recorded message ids are kept, so the live feed and a catch-up never record one twice. */
const SEEN = 5000

export interface Workspace {
  /** Slack's team id, like T0123. */
  readonly team: string
  /** Its slack.com subdomain: the account's name in Switch. */
  readonly domain: string
  readonly name: string
  /** The user it's connected as. */
  readonly user: string
  readonly userName: string
  /** The user token (xoxp-): reads and acts as the user. */
  readonly userToken: string
  /** The app-level token (xapp-): opens the Socket Mode connection its events come on. */
  readonly appToken: string
  readonly connectedAt: number
}

const isWorkspace = (v: unknown): v is Workspace => {
  const r = rec(v)
  return (
    str(r.team) !== "" &&
    str(r.domain) !== "" &&
    str(r.userToken).startsWith("xox") &&
    str(r.appToken).startsWith("xapp-")
  )
}

const readJson = (file: string): unknown => {
  try {
    return parse(readFileSync(file, "utf-8"))
  } catch {
    return null
  }
}

export const workspaces = (): Workspace[] =>
  Object.values(rec(readJson(WORKSPACES))).filter(isWorkspace)

const writeWorkspaces = (all: readonly Workspace[]) => {
  writeFileAtomic(
    WORKSPACES,
    `${JSON.stringify(Object.fromEntries(all.map((w) => [w.team, w])), null, 2)}\n`,
    0o600,
  )
}

export const putWorkspace = (w: Workspace) => {
  writeWorkspaces([...workspaces().filter((x) => x.team !== w.team), w])
}

export const removeWorkspace = (team: string) => {
  writeWorkspaces(workspaces().filter((x) => x.team !== team))
}

export interface TeamState {
  /** The newest message heard, as a ts: a catch-up reads from here. */
  cursor: string
}

export interface State {
  teams: Record<string, TeamState>
  /** Ids of messages recorded lately, newest last. */
  seen: string[]
}

export const loadState = (): State => {
  const raw = rec(readJson(STATE))
  const teams: Record<string, TeamState> = {}
  for (const [team, t] of Object.entries(rec(raw.teams))) {
    if (isRec(t) && str(t.cursor) !== "") {
      teams[team] = { cursor: str(t.cursor) }
    }
  }
  const seen = Array.isArray(raw.seen) ? raw.seen.filter((x) => typeof x === "string") : []
  return { teams, seen }
}

export const saveState = (s: State) => {
  if (s.seen.length > SEEN) {
    s.seen.splice(0, s.seen.length - SEEN)
  }
  writeFileAtomic(STATE, `${JSON.stringify(s)}\n`)
}
