// A file sent over a link that drops, as a phone's does: `PUT /blobs?upload=<id>&at=<from>&of=<size>`
// brings it from there on, under an id of its sender's, and `GET /blobs?upload=<id>` says how much of
// it has come, or what it's stored as. What came before a drop stays in the one stream the store reads
// it from (brain's blobs.ts), so a picture's still never on the disk before its secrets are filled. On
// one bar of LTE a photo is two minutes, and it started over when the link went, the phone was locked,
// or its message was sent.

/** What the store says of one: stored as this, or why not. */
export type Kept = { readonly hash: string; readonly size: number } | string

type Bytes = ReadableStream<Uint8Array>
type Store = (body: Bytes) => Promise<Kept>
interface Reader {
  readonly read: () => Promise<{ readonly value?: Uint8Array | undefined }>
  readonly cancel: () => Promise<void>
}

/** How long one waits for more of it, and is known once it's stored. */
const WAITS = 60 * 60_000

const incoming = (of: number, store: Store, came: () => void) => {
  let got = 0
  /** The store takes no more: it has it all, or refused it. */
  let full = false
  /** The request bringing it, none between two. */
  let from: Reader | null = null
  let brought = Promise.withResolvers<null>()
  let gone = Promise.withResolvers<null>()
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null

  const pause = () => {
    if (from !== null) {
      // One that's cut off already says so again.
      from.cancel().catch(() => null)
      from = null
      brought = Promise.withResolvers()
      gone.resolve(null)
    }
  }

  /** Its next piece, whichever request has it. */
  const piece = async (): Promise<Uint8Array> => {
    const now = from
    if (now === null) {
      await brought.promise
      return await piece()
    }
    // A client that goes has it throw.
    const { value } = await now.read().catch(() => ({ value: undefined }))
    if (now === from && value !== undefined) {
      const next = value.subarray(0, of - got)
      got += next.byteLength
      came()
      return next
    }
    if (now === from) {
      pause()
    }
    return await piece()
  }

  const kept = store(
    new ReadableStream<Uint8Array>(
      {
        start: (out) => {
          stream = out
        },
        pull: async (out) => {
          out.enqueue(await piece())
          if (got === of) {
            full = true
            out.close()
          }
        },
        cancel: () => {
          full = true
          pause()
        },
      },
      { highWaterMark: 0 },
    ),
  )
  return {
    of,
    kept,
    got: () => got,
    full: () => full,
    /** Nothing more is taken of whoever brings it now. */
    pause,
    /** Brings the rest of it, or some: done when that has no more, or another brings it instead. */
    bring: async (body: Bytes) => {
      gone = Promise.withResolvers()
      from = body.getReader()
      brought.resolve(null)
      return await gone.promise
    },
    /** The rest never came. */
    drop: () => {
      if (!full) {
        stream?.error(new Error("Never came whole"))
      }
      pause()
    },
  }
}

/** How far one has got, or what the store said of it. */
export type Said = { readonly at: number } | { readonly kept: Kept }

export const uploads = (store: Store) => {
  const all = new Map<string, ReturnType<typeof incoming> & { ends: Timer }>()

  const begin = (id: string, of: number) => {
    const one = incoming(of, store, () => {
      ends.refresh()
    })
    const forget = () => {
      clearTimeout(ends)
      all.delete(id)
    }
    const ends = setTimeout(() => {
      forget()
      one.drop()
    }, WAITS).unref()
    const made = { ...one, ends }
    all.set(id, made)
    // One refused may be sent again.
    void (async () => {
      if (typeof (await one.kept) === "string") {
        forget()
      }
    })()
    return made
  }

  const how = async (one: ReturnType<typeof incoming>): Promise<Said> =>
    one.full() ? { kept: await one.kept } : { at: one.got() }

  return {
    /** Its sender asks, so brings nothing more by the request it made before. */
    asked: async (id: string): Promise<Said> => {
      const one = all.get(id)
      if (one === undefined) {
        return { at: 0 }
      }
      one.ends.refresh()
      one.pause()
      return await how(one)
    },
    put: async (id: string, at: number, of: number, body: Bytes): Promise<Said> => {
      const one = all.get(id) ?? begin(id, of)
      one.ends.refresh()
      one.pause()
      if (!one.full() && one.of === of && one.got() === at) {
        const kept = await Promise.race([one.kept, one.bring(body)])
        // The store may refuse it without a look at any of it.
        if (kept !== null) {
          one.pause()
          return { kept }
        }
      }
      return await how(one)
    },
  }
}
