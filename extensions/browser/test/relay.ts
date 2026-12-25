// The browser's end of chrome.sock, as its relay keeps it: it says which browser it's in and hello,
// and `take` gets each call the Mac half makes.
import { connect } from "node:net"
import { createInterface } from "node:readline"

import { isJson, SOCKET } from "../src/chrome.ts"
import type { Json } from "../src/chrome.ts"

/** The event loop's next turn: what's come in on a socket by then is read. A fake clock doesn't hold it. */
export const turn = async () => {
  const next = Promise.withResolvers<null>()
  setImmediate(() => {
    next.resolve(null)
  })
  await next.promise
}

export const until = async (done: () => boolean) => {
  while (!done()) {
    await turn()
  }
}

export const relay = (pid: number, take: (call: Json) => void) => {
  const socket = connect(SOCKET)
  const say = (message: Json) => {
    if (socket.writable) {
      socket.write(`${JSON.stringify(message)}\n`)
    }
  }
  createInterface({ input: socket }).on("line", (line) => {
    const message: unknown = JSON.parse(line)
    if (isJson(message) && message.type === "call") {
      take(message)
    }
  })
  say({ type: "browser", name: "Google Chrome", bundle: "com.google.Chrome", pid })
  say({ type: "hello", version: "x", release: "1.3", store: true })
  return {
    reply: (call: Json, reply: Json) => {
      say({ type: "reply", id: call.id, ...reply })
    },
    end: () => {
      socket.end()
    },
  }
}
