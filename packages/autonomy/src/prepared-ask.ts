// Provider-owned approval cards keep their draft, sending action and navigation together.
import { hashOf } from "@switch/brain"
import { Schema } from "effect"

import { Draft, DraftCopy } from "./items.ts"

const args = Schema.Record(Schema.String, Schema.Unknown)
export const ItemLink = Schema.Struct({
  label: Schema.String,
  url: Schema.String.check(Schema.isPattern(/^https?:\/\//u)),
})
const assist = Schema.Union([
  ItemLink,
  Schema.Struct({ label: Schema.String, tool: Schema.String, args }),
  Schema.Struct({ label: Schema.String, target: Schema.String, action: Schema.String, args }),
])

/** A draft as a receipt gives it: its copy's tool named like an assist's (`target`, `action`). */
const ReceiptDraft = Schema.Struct({
  ...Draft.fields,
  copy: Schema.optionalKey(
    Schema.Union([
      DraftCopy,
      Schema.Struct({ target: Schema.String, action: Schema.String, args }),
    ]),
  ),
})

/** The existing provider's `ask` receipt, passed intact to action_item. */
export const PreparedAsk = Schema.Struct({
  type: Schema.Literal("approval"),
  title: Schema.String,
  text: Schema.String,
  drafts: Schema.Array(ReceiptDraft),
  assists: Schema.Array(assist),
  blobs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ blob: Schema.String, name: Schema.String, type: Schema.String })),
  ),
  /** Its extension's widgets on the card, live: each by name, with its input. */
  widgets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        app: Schema.String,
        name: Schema.String,
        input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
      }),
    ),
  ),
  resolve_when: Schema.optionalKey(Schema.String),
})

/** The app and tool a listed name (`app_tool`) calls, null when no app connected now has it. */
export type ToolAt = (name: string) => { readonly app: string; readonly tool: string } | null

/**
 * A listed tool, or an explicitly qualified call from an existing item. With `at`, the tools the
 * gateway lists now, it's the call that will run: `app` and `tool` together, else `tool` alone as
 * listed (an agent gave the gateway's own name, "apps", as app, or the app twice, "browser" and
 * "browser_act": Approve then called no one, Dec 3), and one that names no tool is refused here, as
 * it's made, never at Approve.
 */
export const itemCall = (
  given: {
    readonly app?: string
    readonly tool: string
    readonly args: Readonly<Record<string, unknown>>
  },
  at?: ToolAt | null,
) => {
  if (at) {
    const names = [
      ...new Set(
        [
          given.app === undefined || given.app === "" ? "" : `${given.app}_${given.tool}`,
          given.tool,
        ].filter((n) => n !== ""),
      ),
    ]
    for (const name of names) {
      const found = at(name)
      if (found) {
        return { app: found.app, tool: found.tool, args: given.args }
      }
    }
    throw new Error(
      `Approve would run ${names.join(" or ")}, and no app connected now has that tool. Give send's tool by its name as listed to you (app_tool, like browser_act), without app.`,
    )
  }
  if (given.app !== undefined && given.app !== "") {
    return { app: given.app, tool: given.tool, args: given.args }
  }
  const [app = "", ...rest] = given.tool.split("_")
  if (!app || rest.length === 0) {
    throw new Error("Use a listed app_tool, or give app and tool separately")
  }
  return { app, tool: rest.join("_"), args: given.args }
}

/** Translate once at the receipt boundary, without recreating the provider's draft. */
export const preparedFields = (ask: typeof PreparedAsk.Type) => {
  const calls = ask.assists.flatMap((a) =>
    "url" in a
      ? []
      : [
          "tool" in a
            ? itemCall(a)
            : { app: a.target.split("@")[0] ?? "", tool: a.action, args: a.args },
        ],
  )
  if (calls.length !== 1) {
    throw new Error("An approval card needs exactly one sending action")
  }
  const attachments = (ask.blobs ?? []).map((a) => {
    const blob = hashOf(a.blob)
    if (!blob) {
      throw new Error(`Invalid attachment blob: ${a.name}`)
    }
    return { ...a, blob }
  })
  return {
    title: ask.title,
    body: ask.text,
    kind: ask.type,
    drafts: ask.drafts.map(({ copy, ...d }): typeof Draft.Type =>
      copy === undefined
        ? d
        : {
            ...d,
            copy:
              "target" in copy
                ? { app: copy.target.split("@")[0] ?? "", tool: copy.action, args: copy.args }
                : copy,
          },
    ),
    links: ask.assists.flatMap((a) => ("url" in a ? [a] : [])),
    attachments,
    ...(ask.widgets && { widgets: ask.widgets }),
    send: calls[0],
    ...(ask.resolve_when === undefined ? {} : { resolve_when: ask.resolve_when }),
  }
}
