// What a published page runs to draw its Jot (packages/gateway/src/jot/page.ts writes the page): Jot's own
// web renderer, given the compiled widget the page holds as JSON. Built into the core by scripts/jot-pin.ts.
// Nothing here reaches Switch: what would (a press for an agent, a camera, a model) was taken out before
// the page was written, so an event only reaches the widget's own script.
import { WebRenderer } from "jot/src/render/web"
import { h } from "jot/src/render/web/components/dom"
import { registerComponent } from "jot/src/render/web/core/registry"

/** What only the app can show, said where it would be. */
registerComponent("pagenote", {
  build: ({ n }) => {
    const el = h("div", "page-note")
    el.textContent = typeof n.props.said === "string" ? n.props.said : ""
    return { el }
  },
})

/** A block that failed as it ran. */
interface BlockError {
  readonly block: string
  readonly line?: number
  readonly nodeLine?: number
  readonly message: string
}

/** Nothing a page's widget says or asks goes anywhere: no brain is behind it. */
const hooks = {
  emit: (event: unknown) => event,
  // For who looks at a page's console, as the agent does at its widget's (packages/gateway/src/jot/write.ts).
  escapeError: ({ block, line, nodeLine, message }: BlockError) => {
    const at = line === undefined ? "" : `, line ${String(line)} in it`
    console.error(`line ${String(nodeLine)} (${block}${at}): ${message}`)
  },
  approve: async () => await Promise.resolve(false),
  openUrl: (url: string) => {
    window.open(url, "_blank", "noopener")
  },
}

for (const host of document.querySelectorAll<HTMLElement>(".jot-host")) {
  const held = host.querySelector("script")
  if (held) {
    const ir: unknown = JSON.parse(held.textContent ?? "")
    const stage = document.createElement("div")
    host.replaceChildren(stage)
    new WebRenderer(stage, hooks).render(ir)
  }
}
