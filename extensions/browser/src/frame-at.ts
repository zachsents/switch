// Which frame sits under a point of the page, as the browser's own hit test finds it: how a card
// form's secure box (another site's frame) is told from the page around it.
import { isJson } from "./chrome.ts"
import type { Json } from "./chrome.ts"

const str = (v: unknown) => (typeof v === "string" ? v : "")
const num = (v: unknown) => (typeof v === "number" ? v : null)

/** A debugger command, in the page's own session. */
export type Send = (method: string, params: Json) => Promise<Json>

/**
 * The frame under a point, other than the page's own: its id, and whether it runs in a process of its
 * own (a site other than the page's), whose element is all the page's process holds of it. Null when
 * the point is on the page itself.
 *
 * The hit test skips what has pointer-events: none, as a click does: a page may lay a layer like that
 * over its card boxes (a border or a placeholder drawn above the frame), and the box is still what a
 * click there reaches.
 */
export const frameAt = async (
  send: Send,
  at: { x: number; y: number },
): Promise<{ frameId: string; own: boolean } | null> => {
  const hit = await send("DOM.getNodeForLocation", {
    x: Math.round(at.x),
    y: Math.round(at.y),
    includeUserAgentShadowDOM: false,
    ignorePointerEventsNone: false,
  })
  const backendNodeId = num(hit.backendNodeId)
  if (backendNodeId === null) {
    return null
  }
  // A frame in a process of its own: the hit stops at its element, which names it.
  const described = await send("DOM.describeNode", { backendNodeId })
  const node = isJson(described.node) ? described.node : {}
  const owned = str(node.frameId)
  if (/^i?frame$/iu.test(str(node.nodeName)) && owned !== "") {
    return { frameId: owned, own: true }
  }
  // A frame in the page's process (another origin of the same site): the hit goes on into its
  // document, and says which frame the node it found is in.
  const frameId = str(hit.frameId)
  const tree = await send("Page.getFrameTree", {})
  const top = isJson(tree.frameTree) && isJson(tree.frameTree.frame) ? tree.frameTree.frame : {}
  if (frameId === "" || frameId === str(top.id)) {
    return null
  }
  return { frameId, own: false }
}
