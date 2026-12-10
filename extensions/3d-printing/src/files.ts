// The printer's card: implicit FTPS on port 990, user bblp, the access code as the password, as
// the CLI's ftp_session. The FTP root is the microSD card (a P1's; an H2 or P2S serves only a USB
// drive here, so plates go to those over the tunnel, tunnel.ts); plates go in its root.
import { renameSync } from "node:fs"
import { Client } from "basic-ftp"

import { readConnection } from "./config.ts"

export interface CardFile {
  readonly name: string
  readonly size: number
  /** When it was written, in ms, if the printer says. */
  readonly at: number | null
}

export interface Card {
  /** The files in a folder of the card, its root by default. */
  readonly list: (id: string, folder?: string) => Promise<CardFile[]>
  /**
   * A plate onto the card, telling `progress` the bytes sent as they go. Fails once no byte has gone
   * for STALL_MS (a printer whose Wi-Fi dropped), saying how far it got.
   */
  readonly upload: (
    id: string,
    local: string,
    name: string,
    progress?: (bytes: number) => void,
  ) => Promise<void>
  /** A file off the card, written through a .part beside `local`. */
  readonly download: (id: string, remote: string, local: string) => Promise<void>
}

/** An upload with no byte sent for this long has stalled: it's dropped and fails. */
export const STALL_MS = 90_000
const MB = 1_000_000

const session = async <A>(id: string, work: (client: Client) => Promise<A>): Promise<A> => {
  const conn = readConnection(id)
  const client = new Client(30_000)
  try {
    await client.access({
      host: conn.host,
      port: 990,
      user: "bblp",
      password: conn.accessCode,
      secure: "implicit",
      secureOptions: { rejectUnauthorized: false },
    })
    return await work(client)
  } finally {
    client.close()
  }
}

export const ftpsCard: Card = {
  list: async (id, folder = "/") =>
    await session(id, async (client) => {
      const all = await client.list(folder)
      return all
        .filter((f) => f.isFile)
        .map((f) => ({ name: f.name, size: f.size, at: f.modifiedAt?.getTime() ?? null }))
    }),
  upload: async (id, local, name, progress) => {
    await session(id, async (client) => {
      let bytes = 0
      let last = Date.now()
      let stalled = false
      client.trackProgress((info) => {
        if (info.bytes !== bytes) {
          ;({ bytes } = info)
          last = Date.now()
          progress?.(bytes)
        }
      })
      const watch = setInterval(() => {
        if (Date.now() - last > STALL_MS) {
          stalled = true
          client.close()
        }
      }, 5000)
      try {
        await client.uploadFrom(local, `/${name}`)
      } catch (error) {
        if (stalled) {
          throw new Error(
            `the upload stalled: nothing went for ${STALL_MS / 1000} s, ${(bytes / MB).toFixed(1)} MB in (the printer's Wi-Fi?)`,
            { cause: error },
          )
        }
        throw error
      } finally {
        clearInterval(watch)
        client.trackProgress()
      }
    })
  },
  download: async (id, remote, local) => {
    await session(id, async (client) => {
      await client.downloadTo(`${local}.part`, remote)
    })
    renameSync(`${local}.part`, local)
  },
}
