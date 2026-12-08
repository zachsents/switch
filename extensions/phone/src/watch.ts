// Hears of calls back to the line from ElevenLabs' post-call webhook, posted to this extension's
// address: each finished one becomes a record in comms/phone and a notification. On start it reads
// what finished while it wasn't listening. Its heartbeat (vitals/phone-call) says what is failing now.
import { createHmac, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "node:path"
import { Cause, Effect, Exit, Layer, Option, Queue, Schema } from "effect"
import { AppEvents, isJson, writeFileAtomic } from "switch-ext-kit"
import { hookUrl } from "./hooks/hooks.ts"
import type { Post, Reply } from "./hooks/hooks.ts"

import {
  eleven,
  health,
  HOME,
  keepAudio,
  line,
  need,
  progress,
  record,
  secrets,
  summarize,
} from "./common.ts"
import type { Health } from "./common.ts"
import { Heartbeat } from "./events.ts"
import { errorText, get, list, named, obj, or, str, textOr, truthy } from "./json.ts"

const STATE = path.join(HOME, "watch-state.json")
const HOOK = path.join(HOME, "webhook.json")
/** How old a signed post may be: ElevenLabs' own tolerance. */
const SIGNED_WITHIN_S = 30 * 60
const HEARTBEAT_S = 300
const LINE_EVERY_S = 6 * 3600

const Skipped = Schema.Struct({
  why: Schema.String,
  at: Schema.Finite,
  start: Schema.optionalKey(Schema.Finite),
})
type Skip = typeof Skipped.Type

const Saved = Schema.Struct({
  since: Schema.Finite,
  seen: Schema.Array(Schema.String),
  skipped: Schema.optionalKey(Schema.Record(Schema.String, Skipped)),
  balance_at: Schema.optionalKey(Schema.Finite),
  warned_broken: Schema.optionalKey(Schema.Boolean),
  warned_low: Schema.optionalKey(Schema.Boolean),
})
/** ElevenLabs' webhook to this extension: its id, the secret it signs with, and the address. */
const Hooked = Schema.Struct({ id: Schema.String, secret: Schema.String, address: Schema.String })
const hookedOf = Schema.decodeUnknownOption(Schema.fromJsonString(Hooked))
const savedOf = Schema.decodeUnknownOption(Schema.fromJsonString(Saved))

interface State {
  since: number
  seen: string[]
  skipped: Map<string, Skip>
  balance_at?: number
  warned_broken?: boolean
  warned_low?: boolean
}

/** What's failing now, by part (callbacks, line), each cleared once that part works again. */
const FAILING = new Map<string, string>()
const LAST: { line: Partial<Health>; lineChecked: number } = { line: {}, lineChecked: 0 }

const now = () => Date.now() / 1000

const load = (): State => {
  let text = ""
  try {
    text = readFileSync(STATE, "utf-8")
  } catch {
    // None yet.
  }
  return Option.match(savedOf(text), {
    onNone: () => ({ since: Math.trunc(now()) - 3600, seen: [], skipped: new Map() }),
    onSome: (s) => ({
      ...s,
      seen: [...s.seen],
      skipped: new Map(Object.entries(s.skipped ?? {})),
    }),
  })
}

const save = (state: State) => {
  writeFileAtomic(STATE, JSON.stringify({ ...state, skipped: Object.fromEntries(state.skipped) }))
}

/** A notification on the user's phone, as `sb notify` sent it: through the core's HTTP port. */
const notify = (title: string, text: string) =>
  Effect.promise(async () => {
    const core = textOr(process.env.SWITCH_URL, "")
    if (core === "") {
      return
    }
    const url = new URL("/widgets/iphone/notify", core)
    if (process.env.SWITCH_TOKEN !== undefined) {
      url.searchParams.set("token", process.env.SWITCH_TOKEN)
    }
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ title, body: text }),
      signal: AbortSignal.timeout(60_000),
    }).catch(() => null)
  })

const mark = (part: string, trouble: string | null) => {
  if (trouble !== null && trouble !== "") {
    FAILING.set(part, trouble.slice(0, 300))
  } else {
    FAILING.delete(part)
  }
}

/** What's failing now, in a line, or null. */
const failing = (state: State) => {
  const parts = [...FAILING].map(([part, why]) => `${part}: ${why}`)
  const skipped = [...state.skipped]
  let [latest] = skipped
  for (const kept of skipped) {
    if (latest !== undefined && kept[1].at > latest[1].at) {
      latest = kept
    }
  }
  if (latest !== undefined) {
    const n = skipped.length
    parts.push(
      `skipped ${n} call${n === 1 ? "" : "s"} back it couldn't record ` +
        `(latest ${latest[0]}: ${latest[1].why})`,
    )
  }
  return parts.join("; ") || null
}

/** Records one finished call back. */
const take = (cid: string) =>
  Effect.gen(function* taking() {
    const conv = obj(yield* eleven("GET", `/v1/convai/conversations/${cid}`))
    const s = summarize(conv)
    const dc = obj(obj(conv.analysis).data_collection_results)
    const caller = String(or(get(obj(dc.caller), "value"), s.their_number, "someone"))
    const message = String(or(get(obj(dc.message), "value"), s.summary, "(no message)"))
    const back = get(obj(dc.callback_number), "value")
    const rec = truthy(s.duration_secs) ? yield* keepAudio(cid) : null
    yield* record(
      {
        entity: `phone-call:${cid}`,
        kind: "phone-call",
        name: `Call from ${caller}`,
        summary: `${caller} called back: ${message}`.slice(0, 400),
        facts: {
          direction: "inbound",
          caller,
          message,
          callback_number: back,
          their_number: s.their_number,
          duration_secs: s.duration_secs,
          transcript: s.transcript.map((l) => `${l.who}: ${l.text}`).join("\n"),
          recording: rec,
        },
      },
      [`phone-call:${cid}`],
      0.7,
    )
    const secs = typeof s.duration_secs === "number" ? s.duration_secs : 0
    if (s.transcript.length > 0 && secs > 5) {
      yield* notify(`${caller} called back`, message.slice(0, 300))
    }
  })

/** Calls back that finished while it wasn't listening, and those skipped before. */
const once = (state: State) =>
  Effect.gen(function* checking() {
    const agent = yield* need(yield* secrets, "callback_agent_id")
    const page = obj(
      yield* eleven(
        "GET",
        `/v1/convai/conversations?agent_id=${str(agent)}&page_size=30&call_start_after_unix=${state.since - 600}`,
      ),
    )
    const { skipped } = state
    const todo = new Map<string, number>()
    for (const raw of list(page.conversations)) {
      const c = obj(raw)
      const cid = String(c.conversation_id)
      if (state.seen.includes(cid) || !(c.status === "done" || c.status === "failed")) {
        continue
      }
      todo.set(cid, Math.trunc(Number(or(c.start_time_unix_secs, 0))))
    }
    for (const [cid, kept] of skipped) {
      if (!todo.has(cid)) {
        todo.set(cid, kept.start ?? 0)
      }
    }
    for (const [cid, start] of todo) {
      yield* takeOne(state, cid, start)
    }
    save(state)
  })

/** The webhook as kept, null before one is made. */
const hooked = (): typeof Hooked.Type | null => {
  try {
    return Option.getOrNull(hookedOf(readFileSync(HOOK, "utf-8")))
  } catch {
    return null
  }
}

/**
 * ElevenLabs posting each finished conversation to this extension's address: a workspace webhook
 * (its secret is only given when it's made, so one at this address without a kept secret is made
 * again), set as the workspace's post-call webhook unless another one already is.
 */
const hookUp = Effect.gen(function* hooking() {
  const address = hookUrl()
  if (address === null) {
    return yield* Effect.fail(new Error("no webhook address: set hooks.url in the core's config"))
  }
  let kept = hooked()
  if (kept?.address !== address) {
    const listed = obj(yield* eleven("GET", "/v1/workspace/webhooks"))
    for (const raw of list(listed.webhooks)) {
      const w = obj(raw)
      if (str(w.webhook_url) === address) {
        yield* eleven("DELETE", `/v1/workspace/webhooks/${str(w.webhook_id)}`)
      }
    }
    const made = obj(
      yield* eleven("POST", "/v1/workspace/webhooks", {
        settings: { auth_type: "hmac", name: "Switch", webhook_url: address },
      }),
    )
    kept = { id: str(made.webhook_id), secret: str(made.webhook_secret), address }
    if (kept.id === "" || kept.secret === "") {
      return yield* Effect.fail(new Error("ElevenLabs made no webhook (no id or secret)"))
    }
    writeFileAtomic(HOOK, JSON.stringify(kept), 0o600)
  }
  const settings = obj(obj(yield* eleven("GET", "/v1/convai/settings")).webhooks)
  // null (or missing) when the workspace has none.
  const current =
    typeof settings.post_call_webhook_id === "string" ? settings.post_call_webhook_id : ""
  if (current !== "" && current !== kept.id) {
    return yield* Effect.fail(
      new Error(`the workspace's post-call webhook is another one (${current}); not replaced`),
    )
  }
  if (current === "") {
    yield* eleven("PATCH", "/v1/convai/settings", {
      webhooks: { post_call_webhook_id: kept.id, events: ["transcript"] },
    })
  }
  return kept.id
})

/** Whether ElevenLabs signed `body`: `t=<time>,v0=<hex HMAC-SHA256 of "<time>.<body>">`, lately. */
const signed = (secret: string, header: string, body: string) => {
  const parts = new Map(
    header.split(",").map((p) => {
      const at = p.indexOf("=")
      return [p.slice(0, at).trim(), p.slice(at + 1).trim()] as const
    }),
  )
  const t = parts.get("t") ?? ""
  const v0 = parts.get("v0") ?? ""
  if (t === "" || v0 === "" || Math.abs(now() - Number(t)) > SIGNED_WITHIN_S) {
    return false
  }
  const want = Buffer.from(createHmac("sha256", secret).update(`${t}.${body}`).digest("hex"))
  const got = Buffer.from(v0)
  return want.length === got.length && timingSafeEqual(want, got)
}

/** Finished calls back to record, in turn: from the webhook, and skipped ones tried again. */
let heard: Queue.Queue<string> | null = null

/** A post from ElevenLabs: a finished conversation of the callback agent, recorded once. */
export const pushed = (post: Post) =>
  Effect.gen(function* hearing() {
    const kept = hooked()
    if (
      kept === null ||
      !signed(kept.secret, post.headers["elevenlabs-signature"] ?? "", post.body)
    ) {
      const refused: Reply = { status: 401, body: "Bad signature" }
      return refused
    }
    let body: unknown = null
    try {
      body = JSON.parse(post.body)
    } catch {
      body = null
    }
    const data = isJson(body) ? body.data : null
    if (!isJson(body) || body.type !== "post_call_transcription" || !isJson(data)) {
      return null
    }
    const agent = str(obj(yield* Effect.orElseSucceed(secrets, () => ({}))).callback_agent_id)
    const cid = str(data.conversation_id)
    if (cid !== "" && data.agent_id === agent && heard !== null) {
      yield* Queue.offer(heard, cid)
    }
    return null
  })

/** One finished call back recorded; one that fails is kept, with why, and tried again later. */
const takeOne = (state: State, cid: string, start: number) =>
  Effect.gen(function* takingOne() {
    if (state.seen.includes(cid)) {
      return
    }
    const done = yield* Effect.exit(take(cid))
    if (Exit.isFailure(done)) {
      state.skipped.set(cid, {
        why: named(Cause.squash(done.cause)).slice(0, 300),
        at: Math.trunc(now()),
        start,
      })
    } else {
      state.skipped.delete(cid)
      state.seen = [...state.seen, cid].slice(-200)
      state.since = Math.max(state.since, start)
    }
    save(state)
  })

/**
 * The line's health every 6 hours, recorded as phone-line:switch: a notification once when it
 * can't place calls, and once when Twilio's credit drops under $5. While it can't, checked again
 * each heartbeat, unrecorded, so its failing clears once it can.
 */
const checkup = (state: State) =>
  Effect.gen(function* checking() {
    const due = now() - (state.balance_at ?? 0) >= LINE_EVERY_S
    if (!due && !(FAILING.has("line") && now() - LAST.lineChecked >= HEARTBEAT_S)) {
      return
    }
    LAST.lineChecked = now()
    const h = yield* health
    LAST.line = h
    const problems = h.problems.join("; ")
    mark("line", h.ok ? null : problems)
    if (!due) {
      return
    }
    state.balance_at = now()
    const b = h.twilio_balance_usd
    let summary = line() + (b === undefined ? "" : `, Twilio credit $${b.toFixed(2)}`)
    summary += h.ok ? ", ready to call" : `: ${problems}`
    yield* record({
      entity: "phone-line:switch",
      kind: "phone-line",
      name: "Switch's phone line",
      summary: summary.slice(0, 400),
      facts: { ...h, number: line() },
    })
    if (!h.ok && state.warned_broken !== true) {
      yield* notify("My phone line can't place calls", problems.slice(0, 300))
      state.warned_broken = true
    } else if (h.ok) {
      state.warned_broken = false
    }
    if (b !== undefined && b < 5 && state.warned_low !== true) {
      yield* notify(
        "My phone line is low on credit",
        `Twilio has $${b.toFixed(2)} left, about ${Math.trunc(b / 0.16)} minutes of calls to Japanese landlines.`,
      )
      state.warned_low = true
    } else if (b !== undefined && b >= 5) {
      state.warned_low = false
    }
    save(state)
  })

const heartbeat = (state: State) =>
  Effect.gen(function* beating() {
    const events = yield* AppEvents
    const trouble = failing(state)
    const h = LAST.line
    yield* events.emit(
      Heartbeat.record({
        entity: "sense:phone-call",
        summary: (trouble === null ? "Ready" : `Failing: ${trouble}`).slice(0, 600),
        facts: {
          failing: trouble,
          skipped: Object.fromEntries(state.skipped),
          line_ok: h.ok ?? null,
          twilio_balance_usd: h.twilio_balance_usd ?? null,
          line_checked_at: h.checked_at ?? null,
        },
      }),
    )
  })

/** One part's work, its trouble marked or cleared. */
const step = <R>(part: string, name: string, effect: Effect.Effect<unknown, unknown, R>) =>
  Effect.gen(function* stepping() {
    const done = yield* Effect.exit(effect)
    if (Exit.isSuccess(done)) {
      mark(part, null)
    } else {
      const e = Cause.squash(done.cause)
      mark(part, named(e))
      yield* progress(`watch: ${name}: ${errorText(e)}`)
    }
  })

/** Beside the server for as long as it runs: calls back as ElevenLabs posts them, the line's health. */
export const watching = Layer.effectDiscard(
  Effect.gen(function* watch() {
    const state = load()
    const queue = yield* Queue.unbounded<string>()
    heard = queue
    let said: string | null = null
    let lastBeat = 0
    const beat = (due: boolean) =>
      Effect.gen(function* beating() {
        const trouble = failing(state)
        if (!due && trouble === said) {
          return
        }
        const done = yield* Effect.exit(heartbeat(state))
        if (Exit.isSuccess(done)) {
          said = trouble
          lastBeat = now()
        } else {
          yield* progress(`watch: heartbeat: ${errorText(Cause.squash(done.cause))}`)
        }
      })
    // Calls back, in turn, as ElevenLabs posts them; first what finished while it wasn't listening.
    yield* Effect.forkScoped(
      Effect.gen(function* hearing() {
        yield* step("webhook", "hook", hookUp)
        yield* step("callbacks", "catch up", once(state))
        yield* beat(false)
        for (;;) {
          const cid = yield* Queue.take(queue)
          yield* takeOne(state, cid, Math.trunc(now()))
          yield* beat(false)
        }
      }),
    )
    yield* Effect.forkScoped(
      Effect.gen(function* keeping() {
        // periodic: the heartbeat its manifest promises, the line's health every 6 hours (Twilio
        // and ElevenLabs push nothing about credit or a number lapsing), a skipped call retried.
        for (;;) {
          yield* Effect.sleep(HEARTBEAT_S * 1000)
          for (const [cid] of state.skipped) {
            yield* Queue.offer(queue, cid)
          }
          if (FAILING.has("webhook")) {
            yield* step("webhook", "hook", hookUp)
          }
          yield* step("line", "checkup", checkup(state))
          yield* beat(now() - lastBeat >= HEARTBEAT_S - 30)
        }
      }),
    )
  }),
)
