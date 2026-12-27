// The client protocol as a route on the core's HttpRouter, T3 Code's way (apps/server ws.ts, MIT,
// Copyright (c) 2026 T3 Tools Inc.): one WebSocket that sends a snapshot of what clients show (or
// the events since a seq, when that's short) and then live events, takes the client's commands and
// its own events back, and answers its requests for older history.
import type { Database } from "bun:sqlite"
import { Effect, Latch, Option, Queue, Schema, Semaphore, Stream } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import type { Socket } from "effect/socket"

import { Brain } from "./brain.ts"
import { storedEvent } from "./defs.ts"
import { EventId } from "./ids.ts"
import { PEER } from "./messages.ts"
import { defineRead, runAsked } from "./reads.ts"
import { HOME } from "./spaces.ts"
import type { Read } from "./reads.ts"
import type { StoredEvent } from "./defs.ts"

/**
 * What clients get: a snapshot without history, the live events they show, and pages on demand.
 * Each is a read (reads.ts), so it runs in a reader thread.
 */
export interface View {
  readonly snapshot: Read<[], Readonly<Record<string, unknown>>>
  /** Whether a live event goes to clients. High-rate streams don't, unless a widget watches the type. */
  readonly live: Read<[event: StoredEvent], boolean>
  /** A private transition may only travel as its public projection, even under a widget watch. */
  readonly project?: ReadonlyMap<string, Read<[event: StoredEvent], StoredEvent | null>>
  /** Older history, by name: a space's chat, a thread's transcript. */
  readonly pages: Readonly<Record<string, Read<[args: unknown], unknown>>>
  /** Whether a client may send this command; some only the core's own routes dispatch. */
  readonly accepts?: (command: string) => boolean
  /** Whether a client may emit an observation; state transitions stay with their owning service. */
  readonly acceptsEvent?: (event: string) => boolean
  /** The same for a client on a slow link, which asks for it (`&view=light`). */
  readonly light?: LightView
}

type State = Readonly<Record<string, unknown>>

/**
 * What a client on a slow link takes: what it draws first, and no more of an event than it draws.
 * The rest is on its pages.
 */
export interface LightView {
  /** `front` is the space on its screen. */
  readonly snapshot: Read<[front: string], State>
  /** What it missed after `since`; null when a snapshot is less, or it's ahead of the log. */
  readonly missed: Read<[since: number], Missed | null>
  /** Live events as it takes them; of the types in `watched` that it draws nothing of, that they came. */
  readonly live: Read<
    [events: readonly StoredEvent[], watched: readonly string[]],
    readonly LightEvent[]
  >
}

/** What a light client missed: events to fold in, then what stands now in place of many more. */
export interface Missed {
  readonly seq: number
  readonly events: readonly LightEvent[]
  readonly state: State
  /** Every type that came, for the widgets on its screen that refresh on them. */
  readonly types: readonly string[]
}

/** A reconnect further behind than this gets a fresh snapshot instead of the events it missed. */
const RESUME_MAX = 5000

/** An event as a light client takes it, with its id where the client looks for it. */
const lightEvent = Schema.Struct({
  seq: Schema.Number,
  id: Schema.optionalKey(Schema.String),
  time: Schema.Number,
  type: Schema.String,
  source: Schema.String,
  payload: Schema.Unknown,
})
export type LightEvent = typeof lightEvent.Type

const syncMessage = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    seq: Schema.Number,
    state: Schema.Record(Schema.String, Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("events"),
    events: Schema.Array(Schema.Union([storedEvent, lightEvent])),
  }),
  /**
   * All a light client missed, through `seq`, whole or not at all: `events` to fold in, then `state`,
   * which stands now whatever it held.
   */
  Schema.Struct({
    type: Schema.Literal("current"),
    seq: Schema.Number,
    events: Schema.Array(lightEvent),
    state: Schema.Record(Schema.String, Schema.Unknown),
    types: Schema.Array(Schema.String),
    /** What it held is from a previous core: to be replaced (`refresh`) once nothing waits. */
    stale: Schema.optionalKey(Schema.Boolean),
  }),
  /** The answer to a client's command or emit, by its `id`. */
  Schema.Struct({ type: Schema.Literal("receipt"), id: Schema.String, seq: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("rejected"), id: Schema.String, reason: Schema.String }),
  /** The answer to a client's `page`. */
  Schema.Struct({ type: Schema.Literal("page"), id: Schema.String, value: Schema.Unknown }),
])
/** What the server sends. A client keeps the last seq it saw and reconnects with `?since=`. */
export type SyncMessage = typeof syncMessage.Type

export const decodeSyncMessage = Schema.decodeUnknownSync(Schema.fromJsonString(syncMessage))

const clientMessage = Schema.Union([
  /** A command, such as `message.post`. `id` makes a retry a no-op. */
  Schema.Struct({
    type: Schema.Literal("command"),
    id: Schema.String,
    command: Schema.String,
    payload: Schema.Unknown,
  }),
  /** An event the client observed itself, such as `ui.viewed`. */
  Schema.Struct({
    type: Schema.Literal("emit"),
    id: EventId,
    event: Schema.String,
    payload: Schema.Unknown,
  }),
  /** Event types a widget on screen refreshes on, beyond what clients get anyway. Replaces the last. */
  Schema.Struct({ type: Schema.Literal("watch"), types: Schema.Array(Schema.String) }),
  /** Older history: `name` is one of the view's pages. */
  Schema.Struct({
    type: Schema.Literal("page"),
    id: Schema.String,
    name: Schema.String,
    args: Schema.Unknown,
  }),
  /** A light client's snapshot again, after the pages it asked for before; `front` as in its address. */
  Schema.Struct({ type: Schema.Literal("refresh"), front: Schema.String }),
])
/** What a client sends: commands and its own events, under the source it connected as. */
export type ClientMessage = typeof clientMessage.Type

const decodeClientMessage = Schema.decodeUnknownOption(Schema.fromJsonString(clientMessage))

/** Whether a watched type names `type`: itself, or `*.<name>` any extension's `<extension>.<name>`. */
export const watches = (watched: readonly string[], type: string) =>
  watched.some((w) => w === type || (w.startsWith("*.") && type.endsWith(w.slice(1))))

const encode = (message: SyncMessage) => {
  if (message.type !== "snapshot") {
    return JSON.stringify(message)
  }
  const start = performance.now()
  const frame = JSON.stringify(message)
  console.warn(`snapshot encode us ${Math.round((performance.now() - start) * 1000)}`)
  return frame
}

/**
 * How much of a message a light client gets at a time, in characters. It's under a second of one bar
 * of LTE: a slow link keeps saying something, and only a dead one goes quiet.
 */
const PIECE = 16 * 1024

/** A message as a light client's frames. A long one's start with a `+` till the last, its `=`. */
const inPieces = (message: string): readonly [string, ...string[]] => {
  const pieces: string[] = []
  let rest = message
  while (rest.length > PIECE) {
    const next = rest.slice(0, PIECE)
    // Never half of a character.
    const piece = next.isWellFormed() ? next : next.slice(0, -1)
    pieces.push(`+${piece}`)
    rest = rest.slice(piece.length)
  }
  const [first, ...more] = pieces
  return first === undefined ? [message] : [first, ...more, `=${rest}`]
}

const text = new TextDecoder()

const head = (db: Database) =>
  db.query<{ seq: number | null }, []>("SELECT max(seq) AS seq FROM events").get()?.seq ?? 0

const headRead = defineRead("brain/sync/head", head)

const isRecord = (v: unknown): v is State =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * The head and the view's snapshot (its read, by name, as this thread's registry has it), in one
 * read so the seq matches what it holds. A light client's is of the space on its screen.
 */
const snapshotRead = defineRead("brain/sync/snapshot", (db, snapshot: string, ...of: string[]) => {
  const ran = runAsked(db, { name: snapshot, args: of })
  if (ran === undefined) {
    throw new Error(`No read ${snapshot} known here`)
  }
  return { seq: head(db), state: isRecord(ran.value) ? ran.value : {} }
})

/**
 * GET /?since=&source=, the daemon's root: `source` is who its commands and events come from
 * ("desktop"). `&view=light&front=<space>` is a client on a slow link (`LightView`).
 */
export const syncLayer = (view: View) =>
  HttpRouter.add("GET", "/", (request) =>
    Effect.gen(function* syncing() {
      const brain = yield* Brain
      const params = new URL(request.url, "http://switch").searchParams
      const raw = params.get("since")
      const since = raw === null ? null : Number(raw)
      if (since !== null && !Number.isSafeInteger(since)) {
        return HttpServerResponse.text("Bad since", { status: 400 })
      }
      // A client speaks as itself, never as the agent, the core or another agent (peer.ts).
      const asked = params.get("source") ?? "client"
      const source = asked === "agent" || asked === "auth" || asked === PEER ? "client" : asked
      const socket: Socket.Socket = yield* request.upgrade
      yield* Effect.scoped(
        Effect.gen(function* streaming() {
          const writer = yield* socket.writer
          const reader = yield* socket.reader
          const light = params.get("view") === "light" ? view.light : undefined
          const send = (m: SyncMessage) =>
            light === undefined ? writer.write(encode(m)) : writer.writeAll(inPieces(encode(m)))
          let watched: readonly string[] = []

          // One at a time, a snapshot asked for again and the events that go on coming: one that
          // passed it on the way would be lost to what it replaces.
          const lane = yield* Semaphore.make(1)
          const sendLight = (to: LightView, front: string) =>
            lane.withPermit(
              brain.read(snapshotRead, to.snapshot.name, front).pipe(
                Effect.tap((snapshot) => send({ type: "snapshot", ...snapshot })),
                Effect.map(({ seq }) => seq),
              ),
            )

          // History and search can wait on the reader for minutes. Keep their order and bound
          // the backlog, but don't hold later commands or their receipts behind a page read.
          const pages =
            yield* Queue.bounded<Extract<ClientMessage, { type: "page" | "refresh" }>>(128)
          const history = Effect.forever(
            Effect.flatMap(Queue.take(pages), (message) => {
              if (message.type === "refresh") {
                return light === undefined
                  ? Effect.void
                  : Effect.asVoid(sendLight(light, message.front))
              }
              const page = view.pages[message.name]
              return page === undefined
                ? send({ type: "rejected", id: message.id, reason: `No page ${message.name}` })
                : brain
                    .read(page, message.args)
                    .pipe(Effect.flatMap((value) => send({ type: "page", id: message.id, value })))
            }),
          )

          const answer = (frame: string | Uint8Array) => {
            const message = Option.getOrUndefined(
              decodeClientMessage(typeof frame === "string" ? frame : text.decode(frame)),
            )
            if (!message) {
              return Effect.void
            }
            if (message.type === "watch") {
              watched = message.types
              return Effect.void
            }
            if (message.type === "page" || message.type === "refresh") {
              return Queue.offer(pages, message).pipe(Effect.asVoid)
            }
            if (message.type === "command" && view.accepts?.(message.command) === false) {
              return send({ type: "rejected", id: message.id, reason: "Not from a client" })
            }
            if (message.type === "emit" && view.acceptsEvent?.(message.event) === false) {
              return send({ type: "rejected", id: message.id, reason: "Not from a client" })
            }
            const done =
              message.type === "command"
                ? brain
                    .dispatch({
                      id: message.id,
                      type: message.command,
                      source,
                      payload: message.payload,
                    })
                    .pipe(Effect.map((r) => r.seq))
                : brain
                    .ingest([
                      { id: message.id, type: message.event, source, payload: message.payload },
                    ])
                    .pipe(Effect.as(0))
            return done.pipe(
              Effect.flatMap((seq) => send({ type: "receipt", id: message.id, seq })),
              Effect.catchTag("Rejected", (r) =>
                send({ type: "rejected", id: message.id, reason: r.reason }),
              ),
            )
          }

          // A cursor from a previous core can hold lines its projection used to show.
          // Replace that cache, even across a short deploy. Resume normally within this core.
          const from = since === null || since <= brain.openedAt ? null : since

          // A short gap replays; a long one (or none given) starts from a snapshot, read in one go so
          // its seq matches what it holds. So does a cursor past the head, as after a restore.
          const catchUp = Effect.gen(function* catching() {
            const behind = from === null ? null : (yield* brain.read(headRead)) - from
            if (from !== null && behind !== null && behind >= 0 && behind <= RESUME_MAX) {
              return from
            }
            const snapshot = yield* brain.read(snapshotRead, view.snapshot.name)
            yield* send({ type: "snapshot", ...snapshot })
            return snapshot.seq
          })
          const live = (after: number) =>
            brain.changes(after).pipe(
              Stream.mapEffect((e) => {
                const projection = view.project?.get(e.type)
                if (projection !== undefined) {
                  return brain.read(projection, e)
                }
                if (watches(watched, e.type)) {
                  return Effect.succeed(e)
                }
                return brain.read(view.live, e).pipe(Effect.map((show) => (show ? e : null)))
              }),
              Stream.filter((e): e is StoredEvent => e !== null),
              Stream.groupedWithin(512, "50 millis"),
              Stream.runForEach((events) => send({ type: "events", events })),
            )

          // The events it missed bring a cache from a previous core up to date too, a hundredth of a
          // snapshot: it asks for that itself, once it's shown them.
          const lightCatchUp = (to: LightView) =>
            Effect.gen(function* catching() {
              const missed = since === null ? null : yield* brain.read(to.missed, since)
              if (missed === null) {
                return yield* sendLight(to, params.get("front") ?? HOME)
              }
              yield* send({ type: "current", ...missed, ...(from === null && { stale: true }) })
              return missed.seq
            })
          const lightLive = (to: LightView, after: number) =>
            brain.changes(after).pipe(
              Stream.groupedWithin(512, "50 millis"),
              Stream.runForEach((came) =>
                lane.withPermit(
                  Effect.gen(function* passing() {
                    const events = yield* brain.read(to.live, came, watched)
                    if (events.length > 0) {
                      yield* send({ type: "events", events })
                    }
                  }),
                ),
              ),
            )

          const inbound = Effect.forever(
            reader.pull.pipe(
              Effect.flatMap((frames) => Effect.forEach(frames, answer, { discard: true })),
            ),
          )
          // What it asks for waits for the snapshot, which comes first. A light client draws what it
          // held meanwhile, so its sends don't wait: only its pages, so none is older than the rest.
          const caughtUp = yield* Latch.make()
          const out =
            light === undefined
              ? catchUp.pipe(Effect.tap(caughtUp.open), Effect.flatMap(live))
              : lightCatchUp(light).pipe(
                  Effect.tap(caughtUp.open),
                  Effect.flatMap((after) => lightLive(light, after)),
                )
          // Disconnect ends all three lanes.
          yield* Effect.raceFirst(
            out,
            Effect.raceFirst(
              light === undefined ? caughtUp.whenOpen(inbound) : inbound,
              caughtUp.whenOpen(history),
            ),
          )
        }),
      ).pipe(Effect.ignore)
      return HttpServerResponse.empty()
    }),
  )
