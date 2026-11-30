// An item's widgets as its card keeps them: an app's by name, or one the agent made, kept as the
// brain app's (`brain/<hash>`), as show_widget keeps one for a chat (gateway's widgetOf), once the
// gateway is up.
import type { WidgetGiven } from "@switch/gateway"
import { Context, Effect, Layer } from "effect"
import type { Rejected } from "switch-ext-kit"

import type { ItemWidget } from "./items.ts"

type Kept = Omit<ItemWidget, "option">
type Keep = (given: WidgetGiven) => Effect.Effect<Kept, Rejected>

export class ItemWidgets extends Context.Service<
  ItemWidgets,
  {
    readonly from: (keep: Keep) => void
    /** Each as kept, its option with it; the first that can't be is why. */
    readonly kept: (
      given: readonly (WidgetGiven & { readonly option?: number })[],
    ) => Effect.Effect<ItemWidget[], Rejected>
  }
>()("switch/ItemWidgets") {
  static readonly layer = Layer.sync(ItemWidgets, () => {
    let keep: Keep | null = null
    return {
      from: (given: Keep) => {
        keep = given
      },
      kept: (given) =>
        Effect.gen(function* keeping() {
          if (keep === null) {
            return yield* Effect.die("Widgets kept before the gateway was up")
          }
          const out: ItemWidget[] = []
          for (const { option, ...w } of given) {
            const widget = yield* keep(w)
            out.push(option === undefined ? widget : { ...widget, option })
          }
          return out
        }),
    }
  })
}
