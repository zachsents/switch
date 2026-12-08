// Files to and from the brain's blob store, so a file moves between Slack and any machine: the core's
// `/blobs`, reached with this extension's own token (`switch sb blob get|put` on any machine).
import { readFileSync } from "node:fs"
import path from "node:path"

import { Effect, Schema } from "effect"

import { rec, str } from "./json.ts"

const core = () => process.env.SWITCH_URL ?? process.env.SWITCH_CORE ?? "http://127.0.0.1:4871"

const at = (pathname: string) => {
  const url = new URL(pathname, core())
  const token = process.env.SWITCH_TOKEN ?? ""
  if (token !== "") {
    url.searchParams.set("token", token)
  }
  return url.toString()
}

export const FileRef = Schema.Struct({
  blob: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
})
export type FileRef = typeof FileRef.Type

/** A file given by its blob (sha256:…) or a path on this machine, as bytes with its name. */
export const bytesOf = (f: FileRef) =>
  Effect.tryPromise({
    try: async () => {
      if (f.path !== undefined && f.path !== "") {
        const p = f.path.replace(/^~(?=\/|$)/u, process.env.HOME ?? "~")
        return { name: f.name ?? path.basename(p), bytes: new Uint8Array(readFileSync(p)) }
      }
      const hash = (f.blob ?? "").replace(/^sha256:/u, "")
      if (hash === "") {
        throw new Error("A file needs a blob or a path")
      }
      const res = await fetch(at(`/blobs/${hash}`))
      if (!res.ok) {
        throw new Error(
          `Blob ${hash.slice(0, 12)}: ${res.status === 404 ? "gone" : String(res.status)}`,
        )
      }
      return {
        name: f.name ?? `file-${hash.slice(0, 8)}`,
        bytes: new Uint8Array(await res.arrayBuffer()),
      }
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })

/** Bytes into the blob store: its key. */
export const putBlob = (bytes: Uint8Array, type: string) =>
  Effect.tryPromise({
    try: async () => {
      const res = await fetch(at("/blobs"), {
        method: "PUT",
        headers: { "Content-Type": type === "" ? "application/octet-stream" : type },
        body: bytes,
      })
      const said = rec(await res.json().catch(() => ({})))
      if (!res.ok || str(said.hash) === "") {
        throw new Error(`Couldn't keep the file: ${str(said.error) || String(res.status)}`)
      }
      return `sha256:${str(said.hash)}`
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })
