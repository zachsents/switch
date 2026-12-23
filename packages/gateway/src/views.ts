// What the agent makes to show: a widget in Jot (jot/compile.ts), kept as a blob, so the same view is
// one blob, named by its hash; it's the brain app's widget of that name (`brain/<hash>`), shown in a
// chat or placed in a space like any app's.
import { Blobs, Brain, defineRead, hashOf } from "@switch/brain"
import { Effect, Option, Schema } from "effect"
import { Rejected } from "switch-ext-kit"

import { jotMessages } from "./jot/compile.ts"
import type { Held } from "./jot/compile.ts"
import { madeOf } from "./jot/records.ts"

/** The brain app's name: the app a view the agent makes is a widget of. */
export const brainName = "brain"

/** A view as it's kept: its title, and its Jot with its data. */
const View = Schema.Struct({
  title: Schema.String,
  jot: Schema.String,
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
})
export type View = typeof View.Type

const decodeView = Schema.decodeUnknownOption(Schema.fromJsonString(View))

/** Keeps a view; its name is its blob's hash. */
export const keepView = (view: View) =>
  Effect.gen(function* keeping() {
    const blobs = yield* Blobs
    const stored = yield* blobs
      .put(Response.json(view).body ?? new ReadableStream())
      .pipe(Effect.mapError((reason) => new Rejected({ reason })))
    return stored.hash
  })

const versionRead = defineRead(
  "gateway/views/version",
  (db, name: string) => madeOf(db, name).version,
)

/**
 * A kept view by its name, or none; one that was changed reads as it is since. A blob from before views
 * were Jot is none.
 */
export const readView = (name: string) =>
  Effect.gen(function* reading() {
    const blobs = yield* Blobs
    const brain = yield* Brain
    const hash = hashOf((yield* brain.read(versionRead, name)) ?? name)
    const at = hash === null ? null : yield* blobs.path(hash)
    if (at === null) {
      return Option.none<View>()
    }
    return decodeView(yield* Effect.promise(async () => await Bun.file(at).text()))
  })

/** A view as a client draws it, holding what its #ids were last set to. */
export const viewMessages = (view: View, held: Held): readonly unknown[] =>
  jotMessages("view", view.jot, view.data ?? {}, { ...held, made: true })
