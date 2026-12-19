// Which provider and model a thread's `model` means. A tier ("heavy", "mid", "light") follows the
// profile, so switching profiles moves every thread; a model id pins its own provider.
import { aliases, SUBSCRIPTIONS, TIERS, tiers } from "@switch/models"
import type { Profile, Subscription, Tier } from "@switch/models"

import { cursorAdapter } from "./cursor.ts"
import { museAdapter } from "./muse.ts"
import { piAdapter } from "./pi.ts"
import { grokAdapter, kiroAdapter, opencodeAdapter, localAcpAdapter } from "./acp-providers.ts"
import { Effect } from "effect"
import { antigravityAdapter } from "./antigravity.ts"
import { fxAdapter } from "./fx.ts"
import { codexAdapter } from "./codex.ts"
import { claudeAdapter } from "./provider.ts"
import type { Adapter } from "./provider.ts"

export const adapters: Readonly<Record<Subscription, Adapter>> = {
  cursor: cursorAdapter("cursor"),
  muse: museAdapter("muse"),
  pi: piAdapter("pi"),
  grok: grokAdapter("grok"),
  kiro: kiroAdapter("kiro"),
  opencode: opencodeAdapter("opencode"),
  acp: {
    provider: "acp",
    start: (s) =>
      s.host.acp === undefined
        ? Effect.die(new Error("ACP agent not installed"))
        : localAcpAdapter("acp", s.host.acp.command, s.host.acp.args, {
            env: () => s.host.acp?.env ?? {},
          }).start(s),
  },
  claude: claudeAdapter,
  fx: fxAdapter,
  codex: codexAdapter,
  antigravity: antigravityAdapter,
}

const isTier = (s: string): s is Tier => TIERS.some((t) => t === s)
const isSubscription = (s: string): s is Subscription => SUBSCRIPTIONS.some((p) => p === s)

export const route = (
  model: string,
  profile: Subscription | Profile,
): { readonly provider: Subscription; readonly id: string; readonly account?: string } => {
  const turnProvider = typeof profile === "string" ? profile : profile.roles.turn.provider
  const selected = turnProvider === "claude-code" ? "claude" : turnProvider
  const subscription = isSubscription(selected) ? selected : "claude"
  if (model === "heavy" && typeof profile !== "string") {
    return {
      provider: subscription,
      id: profile.roles.turn.id,
      ...(profile.roles.turn.account !== undefined && { account: profile.roles.turn.account }),
    }
  }
  if (isTier(model)) {
    return { provider: subscription, id: tiers[subscription][model].id }
  }
  // "astra": a short name pins its own subscription.
  const short = model.trim().toLowerCase()
  const alias = Object.hasOwn(aliases, short) ? aliases[short] : undefined
  if (alias !== undefined) {
    return { provider: alias.provider, id: alias.id }
  }
  // "codex:gpt-6-astra"
  const at = model.indexOf(":")
  const named = at === -1 ? "" : model.slice(0, at)
  if (isSubscription(named)) {
    return { provider: named, id: model.slice(at + 1) }
  }
  for (const p of SUBSCRIPTIONS) {
    if (Object.values(tiers[p]).some((m) => m.id === model)) {
      return { provider: p, id: model }
    }
  }
  if (model.startsWith("gpt-")) {
    return { provider: "codex", id: model }
  }
  if (model.startsWith("gemini-")) {
    return { provider: "antigravity", id: model }
  }
  return { provider: "claude", id: model }
}

/**
 * Where a turn goes when every account of its subscription is at its limit: `to`, tier for tier
 * (a tier's model, or a model one of its tiers names, keeps its tier; any other goes heavy). Null
 * when it's pinned to an account, or already on `to`.
 */
export const overflowRoute = (
  selected: ReturnType<typeof route>,
  to: Subscription,
): ReturnType<typeof route> | null => {
  if (selected.account !== undefined || selected.provider === to) {
    return null
  }
  const own = tiers[selected.provider]
  const tier = TIERS.find((t) => own[t].id === selected.id) ?? "heavy"
  return { provider: to, id: tiers[to][tier].id }
}

/** A share of new work, while it lasts: `fraction` of it (0 to 1) runs on `model` until `until` (ms). */
export interface Share {
  readonly fraction: number
  readonly until: number
  readonly model: string
}

/**
 * Whether the work `id` is in the share: the same answer for the same id every time (a retry is
 * the same task), and `fraction` of ids spread evenly.
 */
export const inShare = (id: string, share: Share, now: number) => {
  if (share.fraction <= 0 || now >= share.until || share.model.trim() === "") {
    return false
  }
  const digest = new Bun.CryptoHasher("sha256").update(id).digest()
  return digest.readUInt32BE(0) / 2 ** 32 < share.fraction
}

/** Subscriptions whose sessions take a max effort: Claude's as is, Codex's and Pi's at their top. */
const MAX_EFFORT: ReadonlySet<Subscription> = new Set<Subscription>(["claude", "codex", "pi"])

/** Why a task can't run at `effort` on `provider`, or null when it can. */
export const effortRefusal = (provider: Subscription, effort: string) =>
  effort === "max" && !MAX_EFFORT.has(provider)
    ? `${provider} has no max effort: give xhigh or less, or a Claude or Codex model`
    : null
