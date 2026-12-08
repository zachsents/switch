// One workspace's Socket Mode connection: Slack pushes each event over it the moment it happens,
// and it's acknowledged at once. When Slack asks for a refresh, the next connection opens before
// this one closes, so nothing falls between. A connection that drops comes back with backoff, and
// says when it was down so the watch can read what came meanwhile.
import { callAsync } from "./api.ts"
import { parse, rec, str } from "./json.ts"
import type { Raw } from "./json.ts"

/** How long a ping may go unanswered before the connection counts as gone. */
const PONG_WITHIN_MS = 15_000
/** How often the connection is pinged to know it's still there. */
const PING_EVERY_MS = 45_000
const BACKOFF_MAX_MS = 60_000

export interface SocketHandlers {
  /** An event Slack pushed (the Events API's `event`, with the envelope's team). */
  readonly event: (team: string, event: Raw) => void
  /** The connection is up: `downSince` is when it last went down, null on a planned refresh. */
  readonly up: (downSince: number | null) => void
  readonly down: (error: string) => void
}

export class Socket {
  private ws: WebSocket | null = null
  private stopped = false
  private downSince: number | null = Date.now()
  private wait = 1000
  private pingTimer: ReturnType<typeof setTimeout> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  /** Set while a refresh's next connection is opening: the old one's close is expected. */
  private refreshing = false
  live = false
  error: string | null = null

  private readonly appToken: string
  private readonly on: SocketHandlers

  constructor(appToken: string, on: SocketHandlers) {
    this.appToken = appToken
    this.on = on
  }

  start() {
    this.stopped = false
    void this.open()
  }

  stop() {
    this.stopped = true
    this.clearTimers()
    this.ws?.close()
    this.ws = null
    this.live = false
  }

  private clearTimers() {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer)
    }
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer)
    }
    this.pingTimer = null
    this.pongTimer = null
  }

  private schedulePing(ws: WebSocket) {
    this.clearTimers()
    // periodic: a liveness ping, since a connection cut without a close (a network change) is
    // otherwise silent; Slack's own events need no clock
    this.pingTimer = setTimeout(() => {
      if (ws !== this.ws) {
        return
      }
      try {
        ws.ping()
      } catch {
        ws.close()
        return
      }
      this.pongTimer = setTimeout(() => {
        if (ws === this.ws) {
          ws.close()
        }
      }, PONG_WITHIN_MS)
    }, PING_EVERY_MS)
  }

  private async open() {
    if (this.stopped) {
      return
    }
    let url: string
    try {
      const opened = await callAsync(this.appToken, "apps.connections.open")
      url = str(opened.url)
    } catch (error) {
      this.failed(error instanceof Error ? error.message : String(error))
      return
    }
    const ws = new WebSocket(url)
    const previous = this.ws
    ws.addEventListener("message", (m) => {
      this.heard(ws, previous, typeof m.data === "string" ? m.data : "")
    })
    ws.addEventListener("pong", () => {
      if (ws === this.ws) {
        this.schedulePing(ws)
      }
    })
    ws.addEventListener("close", () => {
      if (ws !== this.ws) {
        // One that never said hello: a refresh that didn't take, or a first try that failed.
        if (this.refreshing && previous !== null && previous === this.ws) {
          this.refreshing = false
        } else if (this.ws === null && !this.stopped) {
          this.failed("The connection closed before Slack said hello")
        }
        return
      }
      this.ws = null
      this.clearTimers()
      if (this.refreshing) {
        // The refresh's next connection is opening: it takes over, or fails on its own.
        this.live = false
        this.downSince ??= Date.now()
        return
      }
      if (!this.stopped) {
        this.failed("The connection closed")
      }
    })
    ws.addEventListener("error", () => {
      ws.close()
    })
  }

  private heard(ws: WebSocket, previous: WebSocket | null, data: string) {
    const msg = rec(parse(data))
    const type = str(msg.type)
    const envelope = str(msg.envelope_id)
    if (envelope !== "") {
      ws.send(JSON.stringify({ envelope_id: envelope }))
    }
    if (type === "hello") {
      // This one takes over; a refreshed one before it closes quietly.
      this.ws = ws
      if (previous !== null && previous !== ws) {
        previous.close()
      }
      this.refreshing = false
      this.live = true
      this.error = null
      this.wait = 1000
      const was = this.downSince
      this.downSince = null
      this.schedulePing(ws)
      this.on.up(was)
      return
    }
    if (type === "disconnect") {
      // Slack refreshes connections every few hours: the next opens before this one goes.
      if (!this.refreshing && ws === this.ws) {
        this.refreshing = true
        void this.open()
      }
      return
    }
    if (ws === this.ws) {
      this.schedulePing(ws)
    }
    if (type === "events_api") {
      const payload = rec(msg.payload)
      this.on.event(str(payload.team_id), rec(payload.event))
    }
  }

  private failed(error: string) {
    this.live = false
    this.refreshing = false
    this.error = error
    this.downSince ??= Date.now()
    this.on.down(error)
    if (this.stopped) {
      return
    }
    const { wait } = this
    this.wait = Math.min(this.wait * 2, BACKOFF_MAX_MS)
    // timer: the backoff before connecting again after a failure, doubling to a minute
    setTimeout(() => {
      void this.open()
    }, wait)
  }

  /** Since when it's been down, null while up. */
  get down(): number | null {
    return this.downSince
  }
}
