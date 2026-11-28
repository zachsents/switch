// Files a turn names (say's files, an item's attachments, a cover) are paths on the machine the turn
// runs on. On the core's own, the core stores them; on another, that machine's host does (its
// Machine's `blob`), since the core can't read that disk.
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { getThread, Hosts } from "@switch/agent"
import { Blobs, Brain, defineRead, hashOf, ThreadId } from "@switch/brain"
import type { BlobsShape } from "@switch/brain"
import { Effect } from "effect"

const hostOfRead = defineRead(
  "autonomy/turn-files/host",
  (db, thread: string) => getThread(db, ThreadId.make(thread))?.host ?? null,
)

/** The store, its `putFile` reading paths where `thread` runs; the core's own when unknown. */
export const turnBlobs = (thread: string | null) =>
  Effect.gen(function* resolving() {
    const blobs = yield* Blobs
    const brain = yield* Brain
    const hosts = yield* Hosts
    const host = thread === null ? null : yield* brain.read(hostOfRead, thread)
    const machine = host === null ? undefined : hosts.get(host)?.machine
    const expand = (file: string) =>
      file.replace(/^file:\/\//u, "").replace(/^~(?=\/)/u, machine?.home ?? homedir())
    const from = machine?.blob
    if (from === undefined) {
      return {
        ...blobs,
        putFile: (file) => blobs.putFile(expand(file)),
      } satisfies BlobsShape
    }
    const on = machine?.id ?? ""
    return {
      ...blobs,
      putFile: (file) =>
        Effect.gen(function* storing() {
          const said = yield* from(expand(file))
          const hash = said === null ? null : hashOf(said)
          const at = hash === null ? null : yield* blobs.path(hash)
          if (hash === null || at === null) {
            return yield* Effect.fail(`No file ${file} on ${on}`)
          }
          return { hash, size: statSync(at).size }
        }),
    } satisfies BlobsShape
  })
