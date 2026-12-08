// Connecting a workspace: a Slack app of the user's own in it (made from this extension's
// manifest, Socket Mode on, user scopes only), installed as them. Its two tokens come by a sealed
// ask (the user pastes them on the card, nothing passes through a chat), or from files on this
// machine that hold them alone, read once and deleted.
import { readFileSync, rmSync } from "node:fs"
import path from "node:path"

import { Effect } from "effect"
import { Asks, openSealed, sealedKey, writeFileAtomic } from "switch-ext-kit"

import { callAsync } from "./api.ts"
import { parse, rec, str } from "./json.ts"
import { putWorkspace } from "./store.ts"
import type { Workspace } from "./store.ts"

const MANIFEST = path.join(import.meta.dir, "..", "app-manifest.json")
const PENDING = "asks.json"
const USE = "Slack tokens"

/** Slack's page that makes an app from the manifest; the user picks the workspace there. */
export const manifestUrl = () => {
  const manifest = parse(readFileSync(MANIFEST, "utf-8"))
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`
}

const tokensIn = (text: string) => ({
  user: /xox[pc]-[\w-]+/u.exec(text)?.[0] ?? "",
  app: /xapp-[\w-]+/u.exec(text)?.[0] ?? "",
})

/** Checks both tokens with Slack and keeps the workspace they belong to. */
export const adopt = async (userToken: string, appToken: string): Promise<Workspace> => {
  if (userToken === "" || appToken === "") {
    throw new Error(
      "Both tokens are needed: the User OAuth Token (xoxp-) and an App-Level Token (xapp-)",
    )
  }
  const me = await callAsync(userToken, "auth.test")
  // Proves the app token opens Socket Mode (the URL it answers is left unused).
  await callAsync(appToken, "apps.connections.open")
  const team = await callAsync(userToken, "team.info").catch(() => ({}))
  const info = rec(rec(team).team)
  const url = str(me.url)
  const domain =
    str(info.domain) ||
    (/^https:\/\/(?<d>[^.]+)\.slack\.com/u.exec(url)?.groups?.d ?? str(me.team_id))
  const w: Workspace = {
    team: str(me.team_id),
    domain,
    name: str(info.name) || str(me.team),
    user: str(me.user_id),
    userName: str(me.user),
    userToken,
    appToken,
    connectedAt: Date.now(),
  }
  putWorkspace(w)
  return w
}

/** Reads the tokens from files that hold them (each alone, or both), then deletes the files. */
export const fromFiles = async (files: readonly string[]) => {
  const text = files.map((f) => readFileSync(f, "utf-8")).join("\n")
  const t = tokensIn(text)
  const w = await adopt(t.user, t.app)
  for (const f of files) {
    rmSync(f, { force: true })
  }
  return w
}

interface Pending {
  readonly secretKey: string
}

const pending = (): Record<string, Pending> => {
  let raw: unknown = null
  try {
    raw = parse(readFileSync(PENDING, "utf-8"))
  } catch {
    return {}
  }
  const out: Record<string, Pending> = {}
  for (const [k, v] of Object.entries(rec(raw))) {
    const secretKey = str(rec(v).secretKey)
    if (secretKey !== "") {
      out[k] = { secretKey }
    }
  }
  return out
}

/** The sealed ask the user pastes both tokens into, with the steps to make them. */
export const askForTokens = Effect.gen(function* asking() {
  const asks = yield* Asks
  const pair = yield* Effect.promise(async () => await sealedKey())
  const url = manifestUrl()
  const opened = yield* asks.open({
    title: "Connect Slack",
    kind: "sealed",
    body: [
      `1. Make the app: ${url} (pick the workspace).`,
      "2. Basic Information → App-Level Tokens → Generate, with connections:write.",
      "3. OAuth & Permissions → Install to Workspace, then copy the User OAuth Token.",
      "Paste both tokens here (xoxp-… and xapp-…). Another workspace is another app and another card.",
    ].join("\n"),
    answerTo: "connect_answer",
    sealed: { key: pair.key, use: USE },
  })
  writeFileAtomic(
    PENDING,
    `${JSON.stringify({ ...pending(), [opened.id]: { secretKey: pair.secretKey } }, null, 2)}\n`,
    0o600,
  )
  return { item: opened.id, url }
})

/** The sealed answer: opened here, checked, kept. */
export const answer = (input: {
  readonly item: string
  readonly use?: string | undefined
  readonly enc?: string | undefined
  readonly ct?: string | undefined
}) =>
  Effect.gen(function* answering() {
    const all = pending()
    const p = all[input.item]
    if (p === undefined || input.enc === undefined || input.ct === undefined) {
      return { ok: false }
    }
    const { enc } = input
    const { ct } = input
    const secret = yield* Effect.tryPromise({
      try: async () => await openSealed(p.secretKey, input.item, input.use ?? USE, { enc, ct }),
      catch: () => new Error("Can't open it"),
    })
    const t = tokensIn(secret)
    const w = yield* Effect.tryPromise({
      try: async () => await adopt(t.user, t.app),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    })
    const { [input.item]: _, ...rest } = all
    writeFileAtomic(PENDING, `${JSON.stringify(rest, null, 2)}\n`, 0o600)
    return { ok: true, workspace: w.domain, name: w.name }
  })
