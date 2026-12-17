// SolidCraft's MCP tools, served through Switch: each upstream tool under its own name (with its own
// schema), a `folders` tool for where its files may go, and a heartbeat that asks its version.
import { mkdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { CallToolResult, StandardSchemaWithJSON } from "@modelcontextprotocol/server"
import { Effect, Layer, Schema } from "effect"
import {
  AppEvents,
  Rejected,
  answer,
  defineApp,
  defineEvent,
  tool,
  writeFileAtomic,
} from "switch-ext-kit"
import type { App, AppEventsService, Tool } from "switch-ext-kit"

import { asJson } from "./upstream.ts"
import type { Json, ToolResult, Upstream, UpstreamTool } from "./upstream.ts"

/** Only a desktop window answers these; this session is headless. */
const DESKTOP_ONLY = new Set([
  "documents",
  "quit_app",
  "preferences",
  "agent_cursor",
  "running",
  "pending",
  "cancel",
])

const FOLDERS_FILE = path.resolve("folders.json")
const DEFAULT_FOLDER = path.join(os.homedir(), "SolidCraft")

/** The folders its tools may read and write, kept in its own folder. */
export const readFolders = (): readonly string[] => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(FOLDERS_FILE, "utf-8"))
    const kept = asJson(parsed)?.folders
    if (Array.isArray(kept)) {
      return kept.filter((f): f is string => typeof f === "string")
    }
  } catch {
    /* none kept yet */
  }
  return [DEFAULT_FOLDER]
}

const writeFolders = (folders: readonly string[]): void => {
  writeFileAtomic(FOLDERS_FILE, `${JSON.stringify({ folders }, null, 2)}\n`)
}

/** The CLI's arguments: headless, every tool listed, each folder (made if missing) allowed. */
export const serverArgs = (): readonly string[] => {
  const args = ["mcp", "--headless", "--all-tools"]
  for (const folder of readFolders()) {
    try {
      mkdirSync(folder, { recursive: true })
    } catch {
      /* the CLI says it's left out */
    }
    args.push("--allow-path", folder)
  }
  return args
}

/** Its own schema, passed on as it is: SolidCraft checks the arguments itself. */
const passThrough = (schema: Json): StandardSchemaWithJSON => ({
  "~standard": {
    version: 1,
    vendor: "solidcraft",
    jsonSchema: { input: () => schema, output: () => schema },
    validate: (value: unknown) => ({ value }),
  },
})

const textOf = (result: ToolResult): string =>
  result.content
    .flatMap((c) => (c.type === "text" && typeof c.text === "string" ? [c.text] : []))
    .join("\n")

type Block = CallToolResult["content"][number]

/** SolidCraft's text and image content, passed on as it came. */
const block = (c: Json): Block[] => {
  if (c.type === "text" && typeof c.text === "string") {
    return [{ type: "text", text: c.text }]
  }
  if (c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string") {
    return [{ type: "image", data: c.data, mimeType: c.mimeType }]
  }
  return []
}

/**
 * SolidCraft's words for a no to what it was sent, with or without its tool's name first: arguments it
 * can't take or a name the open design doesn't have (`invalid parameters for \`browser.visibility\`:
 * no sketch, body, construction item or joint \`body:base\``), one missing, a command it lacks.
 */
const CALLERS_FAULT =
  /^(?:\w+: )?(?:invalid parameters\b|missing required argument `|unknown (?:command|tool) `)/u
/**
 * A batch's answer when a step failed: JSON, the step's own words in \`failed.error\`. The batch is
 * the caller's fault when that step was (a point not on a face, a name the design lacks).
 */
const stepRefused = (why: string): boolean => {
  if (!why.trimStart().startsWith("{")) {
    return false
  }
  try {
    const error = asJson(asJson(JSON.parse(why))?.failed)?.error
    return typeof error === "string" && CALLERS_FAULT.test(error)
  } catch {
    return false
  }
}
/**
 * SolidCraft's no to a file outside its allowed folders (`export: <path>: <path>: outside the folders
 * this agent may use (<folders>); allow another folder with \`--allow-path DIR\``): the caller asked
 * for a place it may not use, which is its to fix, not the extension failing.
 */
const OUTSIDE_FOLDERS = /: outside the folders this agent may use\b/u

/** What the caller does about it: the folders SolidCraft named stay in its words; the way out follows. */
const outsideAdvice = (why: string): string =>
  `${why.replace(/;\s*allow another folder with `--allow-path DIR`/u, "")}\n(Only the folders above are reachable, and \`--allow-path\` isn't something a caller passes. Export inside a folder it lists, such as ~/SolidCraft/<task>, then copy the file where it should go with a shell command. \`folders\` can add one if it should stay.)`

/** JSON-RPC's Invalid params. */
const INVALID_PARAMS = -32_602

/**
 * What a call SolidCraft said no to throws: a refusal (`check`) when it was the caller's arguments,
 * which never counts toward the extension failing; anything else (a kernel failing, a save that
 * couldn't write) stays an error.
 */
export const failure = (why: string, code: number | null = null): Error => {
  if (OUTSIDE_FOLDERS.test(why)) {
    return new Rejected({ reason: outsideAdvice(why), check: true })
  }
  return code === INVALID_PARAMS || CALLERS_FAULT.test(why) || stepRefused(why)
    ? new Rejected({ reason: why, check: true })
    : new TypeError(why)
}

const forward = (upstream: Upstream, t: UpstreamTool): Tool<never> => ({
  name: t.name,
  description: t.description,
  readOnly: t.annotations?.readOnlyHint === true,
  closed: false,
  speaks: false,
  appOnly: false,
  input: passThrough(t.inputSchema ?? { type: "object", properties: {} }),
  run: (input) =>
    Effect.tryPromise({
      try: async () => {
        const before = upstream.generation
        const result = await upstream.call(t.name, asJson(input) ?? {})
        const restarted =
          before !== 0 && upstream.generation !== before
            ? "\n(SolidCraft had stopped and started a new session: open the design again.)"
            : ""
        if (result.isError) {
          throw failure(`${textOf(result) || "SolidCraft refused it"}${restarted}`)
        }
        const hasMedia = result.content.some((c) => c.type !== "text")
        if (hasMedia || result.structuredContent !== undefined) {
          return answer(result.structuredContent ?? {}, [
            ...result.content.flatMap(block),
            ...(restarted === "" ? [] : [{ type: "text" as const, text: restarted.trim() }]),
          ])
        }
        return `${textOf(result)}${restarted}`
      },
      catch: (error) => {
        if (!(error instanceof Error)) {
          return new Error(String(error))
        }
        // SolidCraft's JSON-RPC error has its code as the cause; anything else is as it was thrown.
        return typeof error.cause === "number" ? failure(error.message, error.cause) : error
      },
    }),
})

const folders = (upstream: Upstream): Tool<never> =>
  tool(
    "folders",
    {
      description:
        "The folders SolidCraft's tools may open, save and export in (each in full). add or remove one (an absolute path) to change them: SolidCraft then starts a new session on the next call, so the open design is closed (save it first).",
      input: Schema.Struct({
        add: Schema.optionalKey(Schema.String),
        remove: Schema.optionalKey(Schema.String),
      }),
    },
    (input) =>
      Effect.sync(() => {
        let list = [...readFolders()]
        const add = input.add === undefined ? undefined : path.resolve(input.add)
        const remove = input.remove === undefined ? undefined : path.resolve(input.remove)
        if (add !== undefined && !list.includes(add)) {
          list.push(add)
        }
        if (remove !== undefined) {
          list = list.filter((f) => f !== remove)
        }
        if (add !== undefined || remove !== undefined) {
          writeFolders(list)
          upstream.stop()
        }
        return { folders: list }
      }),
  )

/** Every this often, as its manifest's `heartbeat` (6 minutes) promises. */
const BEAT = 5 * 60_000

export const Heartbeat = defineEvent(
  "solidcraft.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:solidcraft"),
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      version: Schema.NullOr(Schema.String),
    }),
  }),
)

const versionOf = async (upstream: Upstream): Promise<string> => {
  const result = await upstream.call("version", {})
  const parsed: unknown = JSON.parse(textOf(result))
  const version = asJson(parsed)?.version
  return typeof version === "string" ? version : "unknown"
}

/** The heartbeat: SolidCraft answers its version, or what's wrong. */
export const beating = (upstream: Upstream | null, missing: string) =>
  Layer.effectDiscard(
    Effect.gen(function* starting() {
      const events = yield* AppEvents
      const beat = Effect.gen(function* once() {
        const looked = yield* Effect.promise(async () => {
          if (upstream === null) {
            return { failing: missing, version: null }
          }
          try {
            return { failing: null, version: await versionOf(upstream) }
          } catch (error) {
            return {
              failing: error instanceof Error ? error.message : String(error),
              version: null,
            }
          }
        })
        yield* events.emit(
          Heartbeat.make({
            entity: "sense:solidcraft",
            summary: looked.failing ?? `SolidCraft ${looked.version}`,
            facts: looked,
          }),
        )
      })
      yield* Effect.forkScoped(
        // periodic: the heartbeat, every BEAT ms, with what the SolidCraft session says of itself.
        Effect.forever(
          Effect.andThen(Effect.ignore(beat, { log: "Warn" }), Effect.sleep(`${BEAT} millis`)),
        ),
      )
    }),
  ) satisfies Layer.Layer<never, never, AppEventsService>

const NOTE = `This is a headless SolidCraft session on the machine this extension runs on: one design open at a time, shared by every turn, so open (or new_design) the design you work on first and save it before you're done. Files are reached only in the folders \`folders\` lists; save .sc designs there to hand them to a person, who opens them in SolidCraft. Export STL, 3MF or STEP there for printing or other CAD.`

export const solidcraftApp = (upstream: Upstream | null): App =>
  defineApp({
    name: "solidcraft",
    version: "1",
    instructions:
      upstream === null ? NOTE : `${NOTE}\n\nSolidCraft's own guidance:\n${upstream.instructions}`,
    tools:
      upstream === null
        ? []
        : [
            ...upstream.tools
              .filter((t) => !DESKTOP_ONLY.has(t.name) && !t.name.startsWith("assistant_"))
              .map((t) => forward(upstream, t)),
            folders(upstream),
          ],
    events: [Heartbeat],
  })
