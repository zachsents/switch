// The watch: every connected workspace's new messages (channels, private channels, DMs, group DMs,
// thread replies), recorded once each in comms/slack the moment Slack pushes them over Socket Mode.
// When a connection comes back after being down (or at start), one catch-up read through Slack's
// search fills what came meanwhile. Nothing is read on a clock.
import { Context, Effect, Layer, Ref } from "effect"
import { AppEvents, defineRecord } from "switch-ext-kit"
import type { AppEventsService } from "switch-ext-kit"

import { callAsync } from "./api.ts"
import { arr, first, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"
import {
  conversations,
  maybeConversation,
  forget,
  people,
  person,
  plain,
  whereOf,
} from "./names.ts"
import type { Conv, Kind, Person } from "./names.ts"
import { failingOf, OUTAGE_MS } from "./outage.ts"
import { Socket } from "./socket.ts"
import { loadState, saveState, workspaces } from "./store.ts"
import type { Workspace } from "./store.ts"

/** How often the heartbeat comes when nothing changes. */
const BEAT_EVERY = 5 * 60_000
/** A gap shorter than this needs no catch-up: Slack holds events across a quick reconnect. */
const GAP_MS = 5000

export const Message = defineRecord("slack.message", {
  kind: "observation",
  stream: "comms/slack",
})
export const Heartbeat = defineRecord("slack.heartbeat", {
  kind: "observation",
  stream: "vitals/slack",
})

/** Subtypes that aren't someone saying something. */
const SKIP = new Set([
  "message_changed",
  "message_deleted",
  "message_replied",
  "channel_join",
  "channel_leave",
  "group_join",
  "group_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
  "ekm_access_denied",
  "huddle_thread",
])

const tsMs = (ts: string) => Math.round(Number(ts) * 1000)

const run = async <A, E>(e: Effect.Effect<A, E>) => await Effect.runPromise(e)

const kindOfEvent = (t: string): Kind | null => {
  switch (t) {
    case "channel": {
      return "channel"
    }
    case "group": {
      return "private"
    }
    case "im": {
      return "dm"
    }
    case "mpim": {
      return "group"
    }
    default: {
      return null
    }
  }
}

/** A message's files, as facts. */
export const filesOf = (m: Raw) =>
  arr(m.files).map((f) => ({
    id: str(f.id),
    name: first(str(f.name), str(f.title)),
    title: str(f.title),
    mimetype: str(f.mimetype),
    filetype: str(f.filetype),
    size: typeof f.size === "number" ? f.size : null,
    permalink: str(f.permalink),
  }))

export const linkOf = (w: Workspace, channel: string, ts: string, thread: string) =>
  `https://${w.domain}.slack.com/archives/${channel}/p${ts.replace(".", "")}${thread !== "" && thread !== ts ? `?thread_ts=${thread}&cid=${channel}` : ""}`

export interface Status {
  readonly workspace: string
  readonly name: string
  readonly live: boolean
  readonly error: string | null
  readonly downSince: number | null
}

export class Watch extends Context.Service<
  Watch,
  {
    /** Every workspace's connection, from what's connected now. */
    readonly sync: Effect.Effect<void>
    readonly status: Effect.Effect<readonly Status[]>
    /** Reads every workspace now from its last message heard; answers how many were new. */
    readonly catchUp: Effect.Effect<number>
  }
>()("slack/Watch") {
  static readonly layer: Layer.Layer<Watch, never, AppEventsService> = Layer.effect(
    Watch,
    Effect.gen(function* making() {
      const events = yield* AppEvents
      const state = loadState()
      const seen = new Set(state.seen)
      const sockets = new Map<string, { socket: Socket; w: Workspace }>()
      const recorded = yield* Ref.make(0)
      let lastBeat = 0
      let lastSaid = ""
      let catchUpError: string | null = null

      const emit = async (draft: Parameters<typeof events.emit>[0]) => {
        await Effect.runPromise(events.emit(draft))
      }

      const record = async (w: Workspace, channel: string, m: Raw, kindHint: Kind | null) => {
        const ts = str(m.ts)
        const id = `slack:${w.team}:${channel}:${ts}`
        if (seen.has(id)) {
          return 0
        }
        const who = await run(people(w))
        const where = await run(conversations(w))
        const user = first(str(m.user), str(m.bot_id))
        const u: Person | undefined = str(m.user) === "" ? undefined : await run(person(w, user))
        let c: Conv | undefined = where.get(channel)
        c ??= await run(maybeConversation(w, channel))
        const conv: Conv = c ?? { id: channel, name: channel, kind: kindHint ?? "channel" }
        const me = str(m.user) === w.user
        const text = plain(str(m.text), who, where)
        const files = filesOf(m)
        const raw = str(m.text)
        const mention = raw.includes(`<@${w.user}>`) || /<!(?:here|channel|everyone)/u.test(raw)
        const place = whereOf(conv)
        const agent = u?.bot === true || str(m.bot_id) !== ""
        const name = me
          ? "Me"
          : first(u?.name ?? "", str(rec(m.bot_profile).name), str(m.username), user)
        const thread = str(m.thread_ts)
        const reply = thread !== "" && thread !== ts
        const words = text === "" ? files.map((f) => `[file ${f.name}]`).join(" ") : text
        const dmLike = conv.kind === "dm" || conv.kind === "group"
        const link = linkOf(w, channel, ts, thread)
        const sender = me
          ? { handle: "me", via: "slack", me: true }
          : {
              handle: u?.email ?? `${w.domain}:${user}`,
              via: u?.email === undefined ? "slack" : "email",
              name,
              ...(agent && { agent: true }),
            }
        await emit(
          Message.record(
            {
              entity: id,
              summary: `${name} in ${place} (${w.name} Slack): ${words.slice(0, 300)}`,
              facts: {
                workspace: w.name,
                domain: w.domain,
                team: w.team,
                channel,
                channel_name: conv.name,
                conversation_kind: conv.kind,
                ts,
                thread_ts: thread === "" ? null : thread,
                reply,
                user,
                from: name,
                ...(u?.email !== undefined && { from_email: u.email }),
                from_me: me,
                text,
                files,
                mention,
                unread: !me,
                wakes: !me && !agent && (dmLike || mention),
                link,
                at: new Date(tsMs(ts)).toISOString(),
              },
            },
            {
              id,
              about: [id, `slack-conversation:${w.team}:${channel}`],
              sender,
              message: {
                id,
                conversation: `slack:${w.team}:${channel}${reply ? `:${thread}` : ""}`,
                text: words,
                at: tsMs(ts),
                unread: !me,
                channel: "slack",
                subject: `${place} · ${w.name}`,
              },
            },
          ),
        )
        seen.add(id)
        state.seen.push(id)
        const t = state.teams[w.team]
        if (t === undefined) {
          state.teams[w.team] = { cursor: ts }
        } else if (Number(ts) > Number(t.cursor)) {
          t.cursor = ts
        }
        saveState(state)
        await run(Ref.update(recorded, (n) => n + 1))
        return 1
      }

      /** What came while a workspace's connection was down, through search, oldest first. */
      const catchUpOne = async (w: Workspace) => {
        const from = Number(state.teams[w.team]?.cursor ?? (w.connectedAt / 1000).toFixed(6))
        if (Date.now() / 1000 - from < GAP_MS / 1000) {
          return 0
        }
        // after: is a day, exclusive: from the day before, filtered to what's newer.
        const day = new Date((from - 86_400) * 1000).toISOString().slice(0, 10)
        const found: Raw[] = []
        for (let page = 1; page <= 10; page += 1) {
          const answered = await callAsync(w.userToken, "search.messages", {
            query: `after:${day}`,
            sort: "timestamp",
            sort_dir: "desc",
            count: 100,
            page,
          })
          const got = rec(answered.messages)
          const matches = arr(got.matches)
          const newer = matches.filter((m) => Number(str(m.ts)) > from)
          found.push(...newer)
          const pages = Number(rec(got.paging).pages ?? 1)
          if (newer.length < matches.length || page >= pages) {
            break
          }
        }
        let n = 0
        for (const m of found.toReversed()) {
          const channel = str(rec(m.channel).id)
          const link = str(m.permalink)
          const thread = link === "" ? "" : (new URL(link).searchParams.get("thread_ts") ?? "")
          n += await record(w, channel, { ...m, thread_ts: thread }, null)
        }
        return n
      }

      const catchUpSafely = async (w: Workspace) => {
        try {
          const n = await catchUpOne(w)
          catchUpError = null
          return n
        } catch (error) {
          catchUpError = `${w.domain}: catch-up failed: ${error instanceof Error ? error.message : String(error)}`
          return 0
        }
      }

      const statuses = (): Status[] =>
        [...sockets.values()].map(({ socket, w }) => ({
          workspace: w.domain,
          name: w.name,
          live: socket.live,
          error: socket.error,
          downSince: socket.down,
        }))

      const beat = async (force = false) => {
        const all = statuses()
        const down = all.filter((s) => !s.live)
        const failing = failingOf(all, catchUpError, Date.now())
        const since = down.map((s) => s.downSince ?? Date.now())
        const behind = since.length === 0 ? 0 : Date.now() - Math.min(...since)
        const said = `${failing ?? ""}|${String(behind > 0)}`
        if (!force && said === lastSaid && Date.now() - lastBeat < BEAT_EVERY) {
          return
        }
        lastSaid = said
        lastBeat = Date.now()
        const n = await run(Ref.getAndSet(recorded, 0))
        await emit(
          Heartbeat.record(
            {
              entity: "sense:slack",
              kind: "sense",
              name: "Slack watch",
              summary:
                failing ??
                `Live on ${all.map((s) => s.workspace).join(", ")}; ${String(n)} new since the last beat`,
              facts: {
                failing,
                behind_ms: behind,
                workspaces: all.map((s) => s.workspace),
                live: Object.fromEntries(all.map((s) => [s.workspace, s.live])),
                recorded: n,
                checked_at: Date.now(),
              },
            },
            { about: ["sense:slack"] },
          ),
        ).catch((error: unknown) => {
          console.error(`slack: heartbeat not emitted: ${String(error)}`)
        })
      }

      const heard = async (w: Workspace, e: Raw) => {
        if (str(e.type) !== "message" || SKIP.has(str(e.subtype)) || e.hidden === true) {
          return
        }
        const channel = str(e.channel)
        if (channel === "" || str(e.ts) === "") {
          return
        }
        if (str(e.user) !== "" && (await run(person(w, str(e.user)))) === undefined) {
          forget(w.team)
        }
        try {
          await record(w, channel, e, kindOfEvent(str(e.channel_type)))
        } catch (error) {
          console.error(
            `slack ${w.domain}: couldn't record a message: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }

      const sync = Effect.sync(() => {
        const now = workspaces()
        for (const [team, s] of sockets) {
          const w = now.find((x) => x.team === team)
          if (w === undefined || w.appToken !== s.w.appToken || w.userToken !== s.w.userToken) {
            s.socket.stop()
            sockets.delete(team)
            forget(team)
          }
        }
        for (const w of now) {
          if (!sockets.has(w.team)) {
            const socket = new Socket(w.appToken, {
              event: (_team, e) => {
                void (async () => {
                  await heard(w, e)
                  await beat()
                })()
              },
              up: (downSince) => {
                void (async () => {
                  // A start or a drop (not a planned refresh): what came since the last heard.
                  if (downSince !== null) {
                    await catchUpSafely(w)
                  }
                  await beat(true)
                })()
              },
              down: (error) => {
                console.error(`slack ${w.domain}: ${error}, redialing`)
                void beat(true)
                // timer: once, just past the window, so a workspace still down is said failing
                setTimeout(() => {
                  void beat()
                }, OUTAGE_MS + 1000)
              },
            })
            sockets.set(w.team, { socket, w })
            if (state.teams[w.team] === undefined) {
              state.teams[w.team] = { cursor: (Date.now() / 1000).toFixed(6) }
              saveState(state)
            }
            socket.start()
          }
        }
        void beat(true)
      })

      yield* sync
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const s of sockets.values()) {
            s.socket.stop()
          }
        }),
      )
      // periodic: the heartbeat its manifest promises; messages themselves come pushed
      const timer = setInterval(() => {
        void beat()
      }, BEAT_EVERY)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          clearInterval(timer)
        }),
      )

      return {
        sync,
        status: Effect.sync(statuses),
        catchUp: Effect.promise(async () => {
          let n = 0
          for (const { w } of sockets.values()) {
            n += await catchUpSafely(w)
          }
          await beat(true)
          return n
        }),
      }
    }),
  )
}
