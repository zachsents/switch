import { existsSync, readFileSync, unlinkSync } from "node:fs"
import { Effect, Schema } from "effect"
import {
  AppEvents,
  defineApp,
  defineEvent,
  Host,
  mcpApp,
  Switch,
  tool,
  writeFileAtomic,
} from "switch-ext-kit"
import type { AppEventsService, HostService, SwitchService } from "switch-ext-kit"

const html = readFileSync(new URL("compose.html", import.meta.url), "utf-8")
const jot = readFileSync(new URL("compose.jot", import.meta.url), "utf-8")
const file = "draft.json"
const origin = Schema.Literals(["Flow", "Selection"])
const destination = Schema.Literals(["Draft", "Notes", "Switch"])
const fields = { id: Schema.String, source: origin, text: Schema.String }
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct(fields)))
const saved = () => (existsSync(file) ? decode(readFileSync(file, "utf-8")) : null)

const routed = defineEvent(
  "wispr.routed",
  1,
  Schema.Struct({
    id: Schema.String,
    source: origin,
    destination,
  }),
)
const heartbeat = defineEvent(
  "wispr.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:wispr"),
    summary: Schema.String,
    facts: Schema.Struct({ failing: Schema.NullOr(Schema.String) }),
  }),
)
export const beat = Effect.forever(
  Effect.gen(function* beating() {
    const events = yield* AppEvents
    yield* Effect.ignore(
      events.emit(
        heartbeat.make({
          entity: "sense:wispr",
          summary: "Ready",
          facts: { failing: null },
        }),
      ),
    )
    yield* Effect.sleep("5 minutes")
  }),
)

const compose = tool(
  "compose",
  {
    description: "Open the blank Wispr Flow review widget. No transcript access.",
    readOnly: true,
  },
  () => Effect.succeed({ destinations: ["Draft", "Notes", "Switch"] }),
)

const restore = tool(
  "restore",
  {
    description: "Load the saved draft on explicit request.",
    appOnly: true,
    readOnly: true,
  },
  () =>
    Effect.try({
      try: () => ({ draft: saved() }),
      catch: () => new Error("Cannot read draft"),
    }),
)

const removed = defineEvent("wispr.removed", 1, Schema.Struct({ id: Schema.String }))
const forget = tool(
  "forget",
  {
    description: "Remove only the draft that was opened.",
    appOnly: true,
    input: Schema.Struct({ id: Schema.String }),
  },
  ({ id }) =>
    Effect.gen(function* removing() {
      const events = yield* AppEvents
      const deleted = yield* Effect.try({
        try: () => {
          if (!existsSync(file)) {
            return true
          }
          if (saved()?.id !== id) {
            return false
          }
          unlinkSync(file)
          return true
        },
        catch: () => new Error("Cannot remove draft"),
      })
      if (deleted) {
        yield* Effect.ignore(events.emit(removed.make({ id })))
      }
      return { deleted }
    }),
)

const route = tool(
  "route",
  {
    description: "Route reviewed text once, only from the confirmation control.",
    appOnly: true,
    input: Schema.Struct({ ...fields, destination, previous: Schema.NullOr(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* routing() {
      const { id, source, text } = input
      if (
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id) ||
        !text.trim() ||
        text.length > 32_000
      ) {
        return yield* Effect.fail(new Error("Invalid submission"))
      }
      const events = yield* AppEvents
      let reply = ""
      if (input.destination === "Draft") {
        const stored = yield* Effect.try({
          try: () => {
            const old = saved()
            if (old?.id === id) {
              return old.text === text && old.source === source
            }
            if ((old?.id ?? null) !== input.previous) {
              return false
            }
            writeFileAtomic(file, JSON.stringify({ id, source, text }), 0o600)
            return true
          },
          catch: () => new Error("Cannot save draft"),
        })
        if (!stored) {
          return { status: "conflict" }
        }
      } else if (input.destination === "Notes") {
        const host = yield* Host
        const answer = yield* host
          .call("apps_notes_insert_draft", {
            text,
            request_id: id,
            title: source === "Flow" ? "Wispr Flow" : "Selected text",
          })
          .pipe(Effect.mapError(() => new Error("Notes unavailable")))
        if (
          answer.isError === true ||
          ((answer.structuredContent === undefined || answer.structuredContent === null) &&
            !(Array.isArray(answer.content) && answer.content.length > 0))
        ) {
          return yield* Effect.fail(new Error("Draft not confirmed"))
        }
      } else {
        const agent = yield* Switch
        const answer = yield* agent
          .ask({
            key: id,
            id,
            text,
            title: "Wispr Flow",
            note: `${
              source === "Flow" ? "User-marked Wispr Flow dictation." : "User-selected text."
            } Reviewed for Switch. Normal approvals apply. Routing is not approval for a downstream action.`,
          })
          .pipe(Effect.mapError(() => new Error("Switch unavailable")))
        if (answer.status !== "done") {
          return { status: "incomplete" }
        }
        reply = answer.said.join("\n")
      }
      yield* Effect.ignore(events.emit(routed.make({ id, source, destination: input.destination })))
      return { status: "done", reply }
    }),
)

export const app = defineApp<AppEventsService | HostService | SwitchService>({
  name: "wispr",
  version: "1",
  instructions:
    "Show compose for a chosen dictation. Only the user supplies, reviews and confirms text in the widget. Never read clipboard or history.",
  reaches: { calls: ["apps_notes_insert_draft"] },
  tools: [compose, restore, forget, route],
  events: [heartbeat, routed, removed],
  widgets: [
    {
      name: "compose",
      title: "Wispr Flow",
      surfaces: ["space"],
      tool: "compose",
      resource: "ui://wispr/compose",
      refresh: [routed.type, removed.type],
      size: {
        aspect: "wide",
        min: { cols: 4, rows: 2 },
        preferred: { cols: 5, rows: 3 },
        grows: true,
      },
      jot,
      a2ui: () =>
        mcpApp("compose", {
          title: "Wispr Flow",
          html,
          allowedTools: ["wispr_restore", "wispr_route", "wispr_forget"],
        }),
    },
  ],
})
