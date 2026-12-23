// The brain as an app: reading its log and spaces, posting a message to a space, and where widgets
// show. It reads the gateway for the widgets apps offer, so it's kept once the gateway is up.
import {
  allCovers,
  allSpaces,
  ArchiveSpace,
  Brain,
  CreateSpace,
  MoveSpace,
  RenameSpace,
  spaceFor,
  spaceNamed,
  UnarchiveSpace,
  Condition,
  DescribeUser,
  MoveMessage,
  placements,
  PlaceWidget,
  PostMessage,
  Emoji,
  Tapback,
  ReactToMessage,
  RemoveMessage,
  RemoveWidget,
  RestoreMessage,
  SetSpaceFolder,
  UnsendMessage,
  SpaceId,
  userOf,
  WidgetInput,
  WidgetSize,
  BYPASS,
  Bypass,
  bypassOf,
  defineRead,
  describeSources,
  readingQueries,
  sourceOf,
  spaceColumn,
  emDashRefusal,
  refused,
  stringsIn,
  unheardTask,
  unlessBypassed,
} from "@switch/brain"
import type { Space, Blobs, QuerySource } from "@switch/brain"
import { Effect, Option, Schema } from "effect"

import { answer, Caller, defineApp, Rejected, tool } from "switch-ext-kit"

import { Gateway } from "./gateway.ts"
import {
  PAGE_GUIDE,
  PAGE_MAX,
  PAGE_MAX_HEIGHT,
  PAGE_MIN_HEIGHT,
  PAGE_THEME,
  preparePage,
  themedPage,
  withHeight,
} from "./page.ts"
import type { Pages } from "./pages/pages.ts"
import { pagesTool, publish } from "./pages/tool.ts"
import { Preview } from "./preview.ts"
import { answerWidget, fixWidget, readWidget } from "./jot/tools.ts"
import { jotView } from "./jot/write.ts"
import { brainName, keepView, readView, surfaceOf } from "./views.ts"
import type { View } from "./views.ts"

const parse: (json: string) => unknown = JSON.parse

// The brain app's reads of the brain, by name (reads.ts), so they run in a reader thread.
const spaceNamedRead = defineRead(
  "gateway/brain/space-named",
  (db, given: string) => spaceNamed(db, given, { archived: true }),
  { urgent: "heavy" },
)
const spacesRead = defineRead("gateway/brain/spaces", (db) =>
  db
    .query<Pick<Space, "id" | "name" | "parent"> & { archived: number; aliases: string }, []>(
      "SELECT id, name, parent, archived, aliases FROM spaces ORDER BY id",
    )
    .all()
    .map((s) => ({ ...s, archived: s.archived === 1, aliases: parse(s.aliases) })),
)
const spaceForRead = defineRead(
  "gateway/brain/space-for",
  (db, given: string | undefined, asker: string | null) => spaceFor(db, given, asker),
)
const spaceIdsRead = defineRead(
  "gateway/brain/space-ids",
  (db) => new Set(allSpaces(db).map((s) => s.id)),
)
const coverLooksRead = defineRead("gateway/brain/cover-looks", (db) =>
  allCovers(db).map((c) => c.image),
)
/** The message a reaction goes on: `seq`, else the space's last one not the agent's. */
const reactedRead = defineRead(
  "gateway/brain/reacted",
  (db, space: string, seq: number | undefined) =>
    seq === undefined
      ? db
          .query<{ seq: number; source: string }, [string]>(
            "SELECT seq, source FROM messages WHERE space = ? AND source != 'agent' ORDER BY seq DESC LIMIT 1",
          )
          .get(space)
      : db
          .query<{ seq: number; source: string }, [number]>(
            "SELECT seq, source FROM messages WHERE seq = ?",
          )
          .get(seq),
)
/** A message of the agent's to change: `seq`, else its last one in the space. */
const ownRead = defineRead(
  "gateway/brain/own-message",
  (db, space: string, seq: number | undefined) =>
    seq === undefined
      ? db
          .query<{ seq: number; source: string }, [string]>(
            "SELECT seq, source FROM messages WHERE space = ? AND source = 'agent' ORDER BY seq DESC LIMIT 1",
          )
          .get(space)
      : db
          .query<{ seq: number; source: string }, [number]>(
            "SELECT seq, source FROM messages WHERE seq = ?",
          )
          .get(seq),
)
const placementsRead = defineRead("gateway/brain/placements", (db) => placements(db))
const unheardRead = defineRead("gateway/brain/unheard-task", (db, thread: string) =>
  unheardTask(db, thread),
)
const userRead = defineRead("gateway/brain/user", (db) => userOf(db))
const foldersRead = defineRead("gateway/brain/folders", (db) =>
  db
    .query<{ space: string; machine: string; path: string }, []>(
      "SELECT space, machine, path FROM space_folders ORDER BY space, machine",
    )
    .all(),
)

// Each source's real columns come from the sources themselves, so the description can't drift
// from them: guessed columns (items.created_at, work.id, memories.text) were most failed queries.
const queryDescription = (
  sources: readonly QuerySource[],
) => `Query the brain: a source, then conditions. Rows newest first.
- from: a source (default "events"), with its exact columns in brackets; only these, no others:
${describeSources(sources)}
- where: [{"field": ..., "op": ..., "value": ...}]: field one of the source's columns, or a path into a JSON one ("payload.data.facts.state"); op one of ==, !=, >, >=, <, <=, contains, startsWith, in (a list), exists (true/false), and == when left out ({"field": "type", "value": "x"}).
- events is big: every query on it narrows by type, seq, id or time in where, or since; one on payload or source alone is refused.
- since: minutes back, a number. latest: a field, never true or a number (rows already come newest first): keep the newest row of each of its values, then having: conditions on those (an entity's current state). fields: what to return. oldest: oldest first. limit: default 50, at most 500.
- type, source, space, after: shorthands (type a prefix; after a seq; space the source's own column, payload.space in the log).
Example: {"where": [{"field": "type", "op": "==", "value": "<extension>.<event>"}], "latest": "payload.data.entity", "having": [{"field": "payload.data.facts.state", "op": "==", "value": "open"}]}`

const QUERY_TAKES = [
  "from",
  "where",
  "since",
  "latest",
  "having",
  "fields",
  "oldest",
  "limit",
  "type",
  "source",
  "space",
  "after",
]

const queryTool = (sources: readonly QuerySource[]) =>
  readingQueries(
    tool(
      "query",
      {
        description: queryDescription(sources),
        readOnly: true,
        input: Schema.Struct({
          from: Schema.optionalKey(Schema.String),
          where: Schema.optionalKey(Schema.Array(Condition)),
          since: Schema.optionalKey(Schema.Finite),
          latest: Schema.optionalKey(Schema.String),
          having: Schema.optionalKey(Schema.Array(Condition)),
          fields: Schema.optionalKey(Schema.Array(Schema.String)),
          oldest: Schema.optionalKey(Schema.Boolean),
          limit: Schema.optionalKey(Schema.Finite),
          type: Schema.optionalKey(Schema.String),
          source: Schema.optionalKey(Schema.String),
          space: Schema.optionalKey(SpaceId),
          after: Schema.optionalKey(Schema.Finite),
        }),
      },
      (input) =>
        Effect.gen(function* querying() {
          const brain = yield* Brain
          const { type, source, space, after, ...rest } = input
          const log = (rest.from ?? "events") === "events"
          const from = sourceOf(sources, rest)
          if (from instanceof Rejected) {
            return yield* from
          }
          const where: Condition[] = [...(rest.where ?? [])]
          if (type !== undefined) {
            where.push({ field: "type", op: "startsWith", value: type })
          }
          if (source !== undefined) {
            where.push({ field: "source", op: "==", value: source })
          }
          if (space !== undefined) {
            const id = yield* brain.read(spaceNamedRead, space)
            where.push({ field: spaceColumn(from), op: "==", value: id ?? space })
          }
          if (after !== undefined) {
            where.push({ field: "seq", op: ">", value: after })
          }
          const found = yield* brain.query({ ...rest, where }, "interactive")
          // The log's rows keep the shape this tool has always answered with.
          return log ? { events: found.rows } : found
        }),
    ),
    () => ({ takes: QUERY_TAKES, sources, now: Date.now() }),
  )

const spaces = tool(
  "spaces",
  {
    description: "Every space: id, name, parent, whether it's archived, and its former names.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const brain = yield* Brain
      const found = yield* brain.read(spacesRead)
      return { spaces: found }
    }),
)

/** A space by its id, name or former name (`spaceNamed`), archived ones too, or why not. */
const named = (given: string) =>
  Effect.gen(function* resolving() {
    const brain = yield* Brain
    const found = yield* brain.read(spaceNamedRead, given)
    return found ?? (yield* refused(`No space ${given}`))
  })

/** Why `check`'s words can't go (an em dash, brain's dashes.ts), or null: none, or bypassed. */
const dashesIn = (check: string, texts: readonly string[], bypass: string | undefined) =>
  Effect.gen(function* reading() {
    const caller = yield* Caller
    const dashed = yield* unlessBypassed(emDashRefusal(texts), bypassOf(bypass), {
      check,
      objections: ["dash"],
      work: caller.thread ?? "nowhere",
      ...(caller.space !== null && { space: caller.space }),
    })
    return dashed === null ? null : `${dashed} ${BYPASS}`
  })

/** Where what a tool puts lives: the space given, else the asking work's, else Home (`spaceFor`). */
const placed = (given: string | undefined) =>
  Effect.gen(function* placing() {
    const brain = yield* Brain
    const caller = yield* Caller
    return yield* brain.read(spaceForRead, given, caller.space)
  })

const create = tool(
  "create_space",
  {
    closed: true,
    description:
      "Make a space, only when the user's own words ask for one; never to hold an event or a matter on your own (that goes to the space it's about, or Home). `parent` null puts it at the top level. It's made without a cover: draw one (autonomy_image) and set it (autonomy_cover).",
    input: Schema.Struct({
      name: Schema.String,
      parent: Schema.NullOr(Schema.String),
      about: Schema.optionalKey(Schema.String),
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* creating() {
      const dashed = yield* dashesIn("create_space", [input.name, input.about ?? ""], input.bypass)
      if (dashed !== null) {
        return yield* refused(dashed)
      }
      const brain = yield* Brain
      const parent = input.parent === null ? null : yield* named(input.parent)
      const base = input.name
        .toLowerCase()
        .replaceAll(/[^a-z0-9]+/gu, "-")
        .replaceAll(/^-|-$/gu, "")
        .slice(0, 40)
      const taken = yield* brain.read(spaceIdsRead)
      let id = base || "space"
      for (let n = 2; taken.has(SpaceId.make(id)); n += 1) {
        id = `${base || "space"}-${n}`
      }
      const made = yield* command(CreateSpace.type, {
        id,
        name: input.name.trim(),
        parent,
        ...(input.about !== undefined && { about: input.about }),
      })
      const looks = yield* brain.read(coverLooksRead)
      return {
        id,
        ...made,
        cover: `None yet: draw one with autonomy_image in the look of the spaces' covers, from the blobs in covers, and set it with autonomy_cover.`,
        covers: looks.slice(-3),
      }
    }),
)

const rename = tool(
  "rename_space",
  {
    closed: true,
    description: "Rename a space. Its old name stays known as an alias.",
    input: Schema.Struct({ space: Schema.String, name: Schema.String, bypass: Bypass }),
  },
  (input) =>
    Effect.gen(function* renaming() {
      const dashed = yield* dashesIn("rename_space", [input.name], input.bypass)
      if (dashed !== null) {
        return yield* refused(dashed)
      }
      const id = yield* named(input.space)
      return yield* command(RenameSpace.type, { id, name: input.name })
    }),
)

const moveSpace = tool(
  "move_space",
  {
    closed: true,
    description: "Move a space inside another; `parent` null puts it at the top level.",
    input: Schema.Struct({ space: Schema.String, parent: Schema.NullOr(Schema.String) }),
  },
  (input) =>
    Effect.gen(function* moving() {
      const id = yield* named(input.space)
      const parent = input.parent === null ? null : yield* named(input.parent)
      return yield* command(MoveSpace.type, { id, parent })
    }),
)

const archive = tool(
  "archive_space",
  {
    closed: true,
    description:
      "Settle a space that's done: archived, it leaves the user's view and takes no new events. `undo` opens it again.",
    input: Schema.Struct({ space: Schema.String, undo: Schema.optionalKey(Schema.Boolean) }),
  },
  (input) =>
    Effect.flatMap(named(input.space), (id) =>
      command(input.undo === true ? UnarchiveSpace.type : ArchiveSpace.type, { id }),
    ),
)

const command = (type: string, payload: unknown) =>
  Effect.gen(function* commanding() {
    const brain = yield* Brain
    const receipt = yield* brain.dispatch({
      id: crypto.randomUUID(),
      type,
      source: "agent",
      payload,
    })
    return { seq: receipt.seq }
  })

const react = tool(
  "react",
  {
    closed: true,
    description:
      "React to the user's message, as a tapback: love, like, dislike, laugh, emphasize, question, yes or no; null takes yours back. Or `emoji`: any one emoji as the reaction instead. `seq`: their message, by default their latest in the space. `file`: one of its files instead (a picture in a gallery, a video, a model), by its place among them, 0 the first. Reacting again swaps it. An acknowledgement (got it, on it, started) is a reaction, never a message: 🕐 on their message while you work on it; it turns to `like` by itself once that turn and the tasks it delegated are done.",
    input: Schema.Struct({
      space: SpaceId,
      reaction: Schema.optionalKey(Schema.NullOr(Tapback)),
      emoji: Schema.optionalKey(Emoji),
      seq: Schema.optionalKey(Schema.Finite),
      file: Schema.optionalKey(Schema.Int),
    }),
  },
  (input) =>
    Effect.gen(function* reacting() {
      const brain = yield* Brain
      const space = yield* placed(input.space)
      const said = yield* brain.read(reactedRead, space, input.seq)
      if (!said) {
        return yield* refused("No such message")
      }
      if (said.source === "agent") {
        return yield* refused("Only the user's messages take a reaction")
      }
      const reaction = input.emoji ?? input.reaction
      if (reaction === undefined) {
        return yield* refused("Give a reaction or an emoji")
      }
      // A clock is tied to the work of the turn placing it, which settles it (agent's clocks.ts).
      const caller = yield* Caller
      return yield* command(ReactToMessage.type, {
        seq: said.seq,
        reaction,
        ...(input.file !== undefined && { file: input.file }),
        ...(caller.thread !== null && { by: caller.thread }),
      })
    }),
)

const move = tool(
  "move_exchange",
  {
    closed: true,
    description:
      "Move an exchange to the chat of the space it's about: the message at `seq` and the replies to it.",
    input: MoveMessage.payload,
  },
  (input) =>
    Effect.flatMap(named(input.space), (space) => command(MoveMessage.type, { ...input, space })),
)

const remove = tool(
  "remove_message",
  {
    closed: true,
    description:
      "Take a message out of one space it shows in, where it doesn't belong (a mention that doesn't bear on that space, or the wrong space): it stays in the others, and never leaves its last. The user's own removals are hand labels triage and routing learn from. `undo` puts it back.",
    input: Schema.Struct({
      seq: Schema.Finite,
      space: Schema.String,
      undo: Schema.optionalKey(Schema.Boolean),
    }),
  },
  (input) =>
    Effect.flatMap(named(input.space), (space) =>
      command(input.undo === true ? RestoreMessage.type : RemoveMessage.type, {
        seq: input.seq,
        space,
      }),
    ),
)

/** The agent's own message `seq`, else its last in the space, or why not. */
const own = (space: string | undefined, seq: number | undefined) =>
  Effect.gen(function* owning() {
    const brain = yield* Brain
    const at = yield* placed(space)
    const said = yield* brain.read(ownRead, at, seq)
    if (!said) {
      return yield* refused("No such message")
    }
    if (said.source !== "agent") {
      return yield* refused("Only your own messages: the user's are theirs to change")
    }
    return said.seq
  })

const CHANGES =
  "Within 10 minutes of sending it; past that it can't change, and a short new message corrects it."

const unsend = tool(
  "unsend_message",
  {
    closed: true,
    description: `Unsend a message you sent: when it was wrong as a whole or sent by mistake (a part of it wrong is an edit, autonomy edit_message). It shows as unsent where it was, its words kept and a click away, and is read as taken back. \`seq\`: your message (say returns it), by default your latest in the space. ${CHANGES}`,
    input: Schema.Struct({
      space: Schema.optionalKey(Schema.String),
      seq: Schema.optionalKey(Schema.Finite),
    }),
  },
  (input) =>
    Effect.gen(function* unsending() {
      const seq = yield* own(input.space, input.seq)
      return yield* command(UnsendMessage.type, { seq })
    }),
)

const widgets = tool(
  "widgets",
  {
    description:
      "Where widgets show: each placed widget's app, name, space, index, input and size.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const brain = yield* Brain
      return { widgets: yield* brain.read(placementsRead) }
    }),
)

const place = tool(
  "place_widget",
  {
    closed: true,
    description:
      "Show a widget in a space, or move or resize it: an app's, or one you made (`app` `brain`, `name` from show_widget). A widget can be placed more than once, each placement with its own input (a web page's picture per page): `another` true adds one beside those it has; `id` (as list_widgets gives it) moves or changes that one; neither is its first. `index` is its place among the space's widgets (0 first; none, last). `input` is what its tool is called with, `size` its columns and rows in the space's grid; none keeps what it had.",
    input: Schema.Struct({
      app: Schema.String,
      name: Schema.String,
      space: SpaceId,
      id: Schema.optionalKey(Schema.String),
      another: Schema.optionalKey(Schema.Boolean),
      index: Schema.optionalKey(Schema.Finite),
      input: Schema.optionalKey(WidgetInput),
      size: Schema.optionalKey(WidgetSize),
    }),
  },
  (input) =>
    Effect.gen(function* placing() {
      const space = yield* named(input.space)
      const done = yield* command(PlaceWidget.type, { ...input, space })
      const brain = yield* Brain
      // Its placements now, so a new one's id is at hand to move or remove it by.
      const its = (yield* brain.read(placementsRead)).filter(
        (w) => w.app === input.app && w.name === input.name,
      )
      return { ...done, placements: its }
    }),
)

const unplace = tool(
  "remove_widget",
  {
    closed: true,
    description:
      "Take a widget out of its space: `id` (as list_widgets gives it) one placement of a widget placed more than once; none, its first.",
    input: Schema.Struct({
      app: Schema.String,
      name: Schema.String,
      id: Schema.optionalKey(Schema.String),
    }),
  },
  (input) => command(RemoveWidget.type, input),
)

const SHOWN =
  "Shown in the chat above your reply: don't describe it; say only what it doesn't. `place_widget` with this `widget` puts it among a space's widgets."

const PARTS =
  'A2UI 1.0 components, flat, each with an `id`, one `root`, children by id. Basic: Text (Markdown; a `# ` heading; variant caption), Image, Icon, Row, Column, List, Card, Tabs, Modal, Divider, Button, TextField, CheckBox, ChoicePicker, Slider, DateTimeInput, Video, AudioPlayer. Switch\'s: Line, Slot, Field, Title, and charts taking plain data, each with optional prefix, suffix and height: BarChart {labels, series: [{name, values}] (1 to 8), stacked?, horizontal?}, LineChart and AreaChart {labels, series, stacked?}, Sparkline {values}, DonutChart {slices: [{label, value}]}, ScatterChart {series: [{name, points: [[x, y]]}] (1 to 3), xLabel?, yLabel?}, Histogram {values, bins?}, CalendarHeatmap {days: [{date: YYYY-MM-DD, value}]}, Meter {label?, value, max? (100)}. Layout: Grid {children, columns (1 to 6), min? (px a column needs, 200)}, fewer when narrow; Gallery {children, mode?} of any parts (Images, Videos, Widgets; many alike as children {componentId, path}): mode `strip` (default) a row that scrolls sideways, `slider` one at a time in one frame with a track to scrub, for a sequence (Z-stack, timelapse, before/after series); Widget {app, name, input?} draws another widget live in its place, an app\'s or one you made (app `brain`, `name` as show_widget gave it). Several related live widgets read better side by side: a Grid of Widgets, nested in Columns or Tabs as you like. A property may be bound to `data`: {"@path": "/x"}.'

/** The widgets a surface's Widget parts name that aren't there: no app offers it, no view has it. */
const missingWidgets = (components: readonly Record<string, unknown>[]) =>
  Effect.gen(function* checking() {
    const gateway = yield* Gateway
    const offered = new Set(gateway.widgets().map((w) => `${w.app}/${w.name}`))
    const missing: string[] = []
    for (const c of components) {
      if (c.component !== "Widget" || typeof c.app !== "string" || typeof c.name !== "string") {
        continue
      }
      const there =
        c.app === brainName
          ? Option.isSome(yield* readView(c.name))
          : offered.has(`${c.app}/${c.name}`)
      if (!there) {
        missing.push(`${c.app}/${c.name}`)
      }
    }
    return missing
  })

/** What the agent made to show, as it's kept, or why it can't be. */
const madeView = (input: {
  readonly title?: string
  readonly jot?: string
  readonly components?: readonly Record<string, unknown>[]
  readonly data?: Record<string, unknown>
  readonly page?: string
  readonly height?: number
  readonly bypass?: string
}) =>
  Effect.gen(function* making() {
    const title = input.title?.trim() ?? ""
    if (title === "") {
      return yield* refused("Give what you make a title")
    }
    // Its words, not its data: no em dash (brain's dashes.ts).
    const dashed = yield* dashesIn(
      "show_widget",
      [title, input.jot ?? "", ...stringsIn(input.components ?? []), input.page ?? ""],
      input.bypass,
    )
    if (dashed !== null) {
      return yield* refused(`Not shown. ${dashed}`)
    }
    if (input.jot !== undefined) {
      return yield* jotView(title, input.jot, input.data)
    }
    if (input.page === undefined) {
      const made = surfaceOf(input.components ?? [], input.data)
      if ("wrong" in made) {
        return yield* refused(made.wrong)
      }
      const missing = yield* missingWidgets(input.components ?? [])
      return missing.length > 0
        ? yield* refused(`No widget ${missing.join(", ")}`)
        : ({ title, surface: made.surface } satisfies View)
    }
    if (input.height === undefined) {
      return yield* refused("Give the page its height: preview_html's contentHeight")
    }
    const prepared = preparePage(input.page)
    if ("wrong" in prepared) {
      return yield* refused(prepared.wrong)
    }
    const height = Math.min(PAGE_MAX_HEIGHT, Math.max(PAGE_MIN_HEIGHT, input.height))
    return { title, page: withHeight(prepared.page, height) } satisfies View
  })

/** A widget as it's given to show: an app's by name (`app`, `name`, `input`), or one made. */
export const WidgetGiven = Schema.Struct({
  app: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(WidgetInput),
  title: Schema.optionalKey(Schema.String),
  components: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  page: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(PAGE_MAX))),
  height: Schema.optionalKey(Schema.Finite),
})
export type WidgetGiven = typeof WidgetGiven.Type

/**
 * A widget given to show, as it's kept wherever it shows (a chat's line, an ask): an app's that's
 * offered (in chats, for a chat's), or one made, kept as the brain app's (`brain/<hash>`); with
 * its title.
 */
export const widgetOf = (
  given: WidgetGiven & { readonly bypass?: string; readonly jot?: string },
  chat = true,
) =>
  Effect.gen(function* widgeting() {
    const { app, name } = given
    const made = [given.jot, given.components, given.page].filter((x) => x !== undefined).length
    if (made + (app === undefined && name === undefined ? 0 : 1) !== 1) {
      return yield* refused("Give one: an app's widget (app and name), components, or a page")
    }
    if (app !== undefined || name !== undefined) {
      const gateway = yield* Gateway
      const offered = gateway
        .widgets()
        .find((w) => w.app === app && w.name === name && (!chat || w.surfaces.includes("chat")))
      // A view made before is the brain app's, there for as long as the brain is.
      const kept = app === brainName && name !== undefined && Option.isSome(yield* readView(name))
      if ((!offered && !kept) || app === undefined || name === undefined) {
        return yield* refused(`No${chat ? " chat" : ""} widget ${app ?? ""}/${name ?? ""}`)
      }
      return {
        title: offered?.title ?? given.title ?? name,
        widget: { app, name, ...(given.input !== undefined && { input: given.input }) },
      }
    }
    const view = yield* madeView(given)
    return { title: view.title, widget: { app: brainName, name: yield* keepView(view) } }
  })

const show = tool(
  "show_widget",
  {
    closed: true,
    description: `Show UI in a space's chat. An app's widget: \`app\`, \`name\`, \`input\` (only widgets whose surfaces include chat). Or one you make, with a short \`title\`: \`components\` (and their \`data\`) for what the parts can say, fast and in the house look; or a self-contained HTML \`page\` for drawing they can't, checked first with preview_html, its \`height\` the contentHeight that gave. ${PARTS} Page: ${PAGE_GUIDE}`,
    input: Schema.Struct({
      space: SpaceId,
      ...WidgetGiven.fields,
      bypass: Bypass,
    }),
  },
  (input) =>
    Effect.gen(function* showing() {
      // A task's work goes to its parent in its report, as its words do (autonomy app.ts say).
      const brain = yield* Brain
      const caller = yield* Caller
      if (caller.thread !== null && (yield* brain.read(unheardRead, caller.thread ?? ""))) {
        return yield* refused(
          "In a task, what you show answers the user's words to it, and none have reached it: what's for them goes in your report, or an item when it needs their hands.",
        )
      }
      const space = yield* placed(input.space)
      const { title, widget } = yield* widgetOf(input)
      const posted = yield* command(PostMessage.type, { space, text: title, widget })
      return widget.app === brainName && input.app === undefined
        ? { ...posted, widget, said: SHOWN }
        : posted
    }),
)

const previewHtml = tool(
  "preview_html",
  {
    description: `Check an HTML page before show_widget shows it: a picture of it at \`width\` (240 to 1600; 400 by default, a phone's chat, wider on a desktop) in \`appearance\` dark (default) or light, its contentHeight, and its console. ${PAGE_GUIDE}`,
    readOnly: true,
    input: Schema.Struct({
      page: Schema.String.check(Schema.isMaxLength(PAGE_MAX)),
      width: Schema.optionalKey(Schema.Finite),
      appearance: Schema.optionalKey(Schema.Literals(["dark", "light"])),
    }),
  },
  (input) =>
    Effect.gen(function* previewing() {
      const prepared = preparePage(input.page)
      if ("wrong" in prepared) {
        return yield* refused(prepared.wrong)
      }
      const width = Math.round(Math.min(1600, Math.max(240, input.width ?? 400)))
      const appearance = input.appearance ?? "dark"
      const preview = yield* Preview
      const shot = yield* preview
        .capture({
          page: themedPage(prepared.page, appearance, PAGE_THEME[appearance]),
          width,
          appearance,
        })
        .pipe(Effect.mapError((reason) => new Rejected({ reason })))
      const said = {
        width,
        contentHeight: shot.contentHeight,
        capturedHeight: shot.capturedHeight,
        console: shot.console,
      }
      return answer(said, [
        { type: "image", data: shot.png, mimeType: "image/png" },
        { type: "text", text: JSON.stringify(said) },
      ])
    }),
)

const who = tool("user", { description: "Who the user is: name and about.", readOnly: true }, () =>
  Effect.gen(function* reading() {
    const brain = yield* Brain
    return { user: yield* brain.read(userRead) }
  }),
)

const describe = tool(
  "describe_user",
  {
    description:
      "Set the user's name, or `about`: a line or two of lasting facts about them. Either may be left out.",
    input: Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      about: Schema.optionalKey(Schema.String),
    }),
  },
  (input) => command(DescribeUser.type, input),
)

const folder = tool(
  "folder",
  {
    closed: true,
    description:
      "Set a space's project folder on a machine (an empty path clears it). Its turns, and those of spaces inside it, run on a machine that has it, in it.",
    input: Schema.Struct({ space: SpaceId, machine: Schema.String, path: Schema.String }),
  },
  (input) =>
    Effect.flatMap(named(input.space), (id) =>
      command(SetSpaceFolder.type, { id, machine: input.machine, path: input.path }),
    ),
)

const folders = tool(
  "folders",
  {
    description: "Each space's project folders, by machine.",
    readOnly: true,
  },
  () =>
    Effect.gen(function* listing() {
      const brain = yield* Brain
      const found = yield* brain.read(foldersRead)
      return { folders: found }
    }),
)

/** The brain's app, its query tool describing `sources` (the brain's own). */
export const brainApp = (sources: readonly QuerySource[]) =>
  defineApp<Blobs | Brain | Gateway | Pages | Preview>({
    name: brainName,
    version: "1",
    instructions: "Switch's brain: one ordered log of everything, its spaces, and who the user is.",
    tools: [
      queryTool(sources),
      spaces,
      create,
      rename,
      moveSpace,
      archive,
      react,
      unsend,
      move,
      remove,
      widgets,
      place,
      unplace,
      show,
      previewHtml,
      readWidget,
      answerWidget,
      fixWidget,
      publish,
      pagesTool,
      who,
      describe,
      folder,
      folders,
    ],
  })
