// Files put into a page without Chrome reading them from the disk: an extension's debugger may name a
// path to a file input only when the user has allowed it file URLs ("Not allowed" otherwise). So the
// bytes go into the page in pieces, over the debugger, and the files are built there.
import path from "node:path"

import { CallerError } from "./caller-error.ts"
import { isJson } from "./chrome.ts"
import type { Json } from "./chrome.ts"

/** A debugger command, in the page's own session. */
export type Send = (method: string, params: Json) => Promise<Json>

/** A piece's bytes: 800 KB in base64, as Chrome takes at most 1 MB a message from this Mac. */
const PIECE = 600_000

/** The handles an upload leaves, let go at its end. */
export const UPLOAD_GROUP = "switch-upload"

/** Runs in the node's world: an empty list of the files to come. */
const BEGIN = "function (files) { return files.map((f) => ({ ...f, parts: [] })) }"

/** Adds one piece to the list's file `i`. */
const ADD = `function (i, piece) {
  this[i].parts.push(new Blob([Uint8Array.from(atob(piece), (c) => c.charCodeAt(0))]))
}`

/** The files, built, in a DataTransfer: what an input's files are set from, and what a drop carries. */
const BUILT = `const data = new DataTransfer()
  for (const f of list) {
    const file = new File(f.parts, f.name, { type: f.type, lastModified: f.modified })
    if (file.size !== f.size) throw new Error(f.name + " changed as it was read")
    data.items.add(file)
  }`

/** Sets a file input's files and says so to the page, as its picker does. */
const SET = `function (list) {
  ${BUILT}
  this.files = data.files
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
  this.dispatchEvent(new Event("change", { bubbles: true }))
}`

/**
 * A drag's events at the element's middle. Each says whether the page took it: it stopped the
 * browser's own handling, and not only in a guard on the whole document against stray drops.
 */
const DRAG = `const box = this.getBoundingClientRect()
  const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
  const drag = (type) => {
    const event = new DragEvent(type, { ...at, dataTransfer: data, bubbles: true, cancelable: true, composed: true })
    let guarded = false
    const root = this.ownerDocument.documentElement
    const passing = (e) => { guarded = !e.defaultPrevented }
    root.addEventListener(type, passing)
    this.dispatchEvent(event)
    root.removeEventListener(type, passing)
    return event.defaultPrevented && !guarded
  }`

/** Whether the element takes a drag of files, before any bytes are sent. */
const TAKES = `function (files) {
  const data = new DataTransfer()
  for (const f of files) data.items.add(new File([], f.name, { type: f.type }))
  data.effectAllowed = "all"
  ${DRAG}
  drag("dragenter")
  const takes = drag("dragover")
  if (!takes) drag("dragleave")
  return takes
}`

const DROP = `function (list) {
  ${BUILT}
  data.effectAllowed = "all"
  ${DRAG}
  drag("dragover")
  return drag("drop")
}`

/** A function run on a handle, in its world: what it returned. */
const on = async (send: Send, objectId: string, body: string, args: Json[], isValue = true) => {
  const reply = await send("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: body,
    arguments: args,
    returnByValue: isValue,
    objectGroup: UPLOAD_GROUP,
  })
  if (reply.dialog === true) {
    throw new CallerError(
      "The page opened a dialog, which holds its scripts until it's answered (op dialog)",
    )
  }
  if (isJson(reply.exceptionDetails)) {
    const { exception, text } = reply.exceptionDetails
    const said = isJson(exception) ? exception.description : text
    throw new Error(String(said).split("\n")[0])
  }
  return isJson(reply.result) ? reply.result : {}
}

/** The files as the page is told of them: a type only when the name says one, as Chrome's picker does. */
const described = (paths: readonly string[]) =>
  paths.map((p) => {
    const file = Bun.file(p)
    const type = file.type.split(";")[0] ?? ""
    return {
      name: path.basename(p),
      type: type === "application/octet-stream" ? "" : type,
      size: file.size,
      modified: file.lastModified,
    }
  })

/** Sends the files' bytes into the world of `node`, a debugger handle: the list, as a handle there. */
const sent = async (send: Send, node: string, paths: readonly string[]) => {
  const { objectId } = await on(send, node, BEGIN, [{ value: described(paths) }], false)
  if (typeof objectId !== "string") {
    throw new TypeError("The page took no files")
  }
  for (const [i, p] of paths.entries()) {
    const file = Bun.file(p)
    for (let from = 0; from < file.size; from += PIECE) {
      const bytes = await file.slice(from, from + PIECE).arrayBuffer()
      const piece = Buffer.from(bytes).toString("base64")
      await on(send, objectId, ADD, [{ value: i }, { value: piece }])
    }
  }
  return objectId
}

/**
 * The file input whose picker opened (`opened`: Page.fileChooserOpened), as a debugger handle in a
 * world of this extension's own in its frame. It may be in no document: one a script made to press.
 */
export const chosenInput = async (send: Send, opened: Json) => {
  const made = await send("Page.createIsolatedWorld", {
    frameId: opened.frameId,
    worldName: "switch-frame",
  })
  const found = await send("DOM.resolveNode", {
    backendNodeId: opened.backendNodeId,
    executionContextId: made.executionContextId,
    objectGroup: UPLOAD_GROUP,
  })
  if (!isJson(found.object) || typeof found.object.objectId !== "string") {
    throw new TypeError("Chrome gave no file input for the picker the page opened")
  }
  return found.object.objectId
}

/** Puts files into a file input, a debugger handle. */
export const setFiles = async (send: Send, input: string, paths: readonly string[]) => {
  const many = await on(
    send,
    input,
    "function () { return this.multiple || this.webkitdirectory }",
    [],
  )
  if (paths.length > 1 && many.value !== true) {
    throw new CallerError("This input takes one file")
  }
  await on(send, input, SET, [{ objectId: await sent(send, input, paths) }])
}

/** Drops files on an element, a debugger handle; false when the page doesn't take them there. */
export const dropFiles = async (send: Send, target: string, paths: readonly string[]) => {
  const takes = await on(send, target, TAKES, [{ value: described(paths) }])
  if (takes.value !== true) {
    return false
  }
  const dropped = await on(send, target, DROP, [{ objectId: await sent(send, target, paths) }])
  return dropped.value === true
}
