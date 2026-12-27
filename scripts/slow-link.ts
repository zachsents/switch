// A bad link in front of a core, for what's sent through it and nothing else: a relay on this
// machine that holds each connection's bytes for as long as a phone's radio would. Each way has one
// radio, which every connection shares, and each connection a window of its own, as TCP's.
// slow-link-bench.ts runs the iPhone app over it.
//   bun scripts/slow-link.ts <port to listen on> <a test core's port> [bar1 | lte | none]

export interface Profile {
  /** What it carries each way, in kbit/s: 0 is no limit. */
  readonly down: number
  readonly up: number
  /** A round trip with nothing queued, and the most more each way takes now and then, in ms. */
  readonly rtt: number
  readonly jitter: number
  /** The share of packets lost, each way. */
  readonly loss: number
}

export const PROFILES = {
  none: { down: 0, up: 0, rtt: 0, jitter: 0, loss: 0 },
  /** One bar of LTE, at the edge of a cell: some 55 KB a second once it's going. */
  bar1: { down: 700, up: 250, rtt: 240, jitter: 120, loss: 0.005 },
  lte: { down: 12_000, up: 5000, rtt: 60, jitter: 20, loss: 0.002 },
} as const satisfies Record<string, Profile>

const SEGMENT = 1200
/** An IP and a TCP header, and a tunnel's. */
const HEADERS = 60
/** What a radio's own queue holds before a sender hears that it's full. */
const QUEUE = 128 * 1024
/** What a sender's socket holds of what it's yet to send, before the sender's made to wait. */
const HELD = Math.ceil((128 * 1024) / SEGMENT)
const FIRST_WINDOW = 10
/** Before a lost packet with none behind it is sent again, at the least, and one that opens a connection. */
const TIMEOUT = 300
const OPENING = 1000
/** How long each try after that waits, in those: a packet's, and an iPhone's to open a connection. */
const RETRIES = [1, 2, 4, 8, 16, 32, 64]
const DIALS = [1, 1, 1, 1, 1, 2, 4, 8, 16, 32]

interface Peer {
  write: (bytes: Uint8Array) => number
  end: () => unknown
}

interface Sender {
  pause: () => void
  resume: () => void
}

interface Phone extends Sender {
  terminate: () => void
}

/** What's to be written to a socket, kept while it's full. */
class Outlet {
  private readonly queue: Uint8Array[] = []
  private peer: Peer | null = null
  private ended = false

  attach(peer: Peer) {
    this.peer = peer
    this.drain()
  }

  write(bytes: Uint8Array) {
    this.queue.push(bytes)
    this.drain()
  }

  end() {
    this.ended = true
    this.drain()
  }

  drain() {
    if (this.peer === null) {
      return
    }
    for (let [next] = this.queue; next !== undefined; [next] = this.queue) {
      const took = Math.max(0, this.peer.write(next))
      if (took < next.length) {
        this.queue[0] = next.subarray(took)
        return
      }
      this.queue.shift()
    }
    if (this.ended) {
      this.peer.end()
    }
  }
}

export const slowLink = (
  ports: { readonly listen: number; readonly core: number },
  first: Profile,
) => {
  let profile = first
  /** The same run of luck each time. */
  let luck = 7
  const random = () => {
    luck = (luck * 48_271) % 2_147_483_647
    return luck / 2_147_483_647
  }
  /** When each way's radio is done with what it was given. */
  const radio = { up: 0, down: 0 }
  /** Nothing passes between these. */
  let out = { from: 0, to: 0 }
  /** Bytes that got through each way, and when one last did, either way and down. */
  const passed = { up: 0, down: 0, last: 0, lastDown: 0 }
  const roundTrip = () => Math.max(TIMEOUT, profile.rtt * 2)

  /** When what's first sent `at` gets through, sent again after each of `waits` timeouts till it does. */
  const through = (at: number, timeout: number, waits: readonly number[]) => {
    let next = at
    for (const wait of waits) {
      next += next < out.to ? wait * timeout : 0
    }
    return next
  }

  /** One way of one connection. */
  class Lane {
    private readonly way: "up" | "down"
    private readonly opens: number
    private readonly to: Outlet
    private readonly waiting: Uint8Array[] = []
    private readonly air: { bytes: Uint8Array; lands: number }[] = []
    private window = FIRST_WINDOW
    private slow = Number.POSITIVE_INFINITY
    private flying = 0
    private lands = 0
    private sent = 0
    private ended = false
    private flight: Timer | null = null
    /** Whose it is, while it's made to wait. */
    private held: Sender | null = null
    dead = false

    constructor(way: "up" | "down", opens: number, to: Outlet) {
      this.way = way
      this.opens = opens
      this.to = to
      setTimeout(
        () => {
          this.pump()
        },
        Math.ceil(opens - performance.now()) + 1,
      )
    }

    push(bytes: Uint8Array, from: Sender) {
      for (let at = 0; at < bytes.length; at += SEGMENT) {
        this.waiting.push(bytes.slice(at, at + SEGMENT))
      }
      if (this.waiting.length > HELD) {
        this.held = from
        from.pause()
      }
      this.pump()
    }

    end() {
      this.ended = true
      this.pump()
    }

    private pump() {
      const now = performance.now()
      if (this.dead || now < this.opens) {
        return
      }
      // Quiet a while, TCP starts slowly again.
      if (this.flying === 0 && now - this.sent > roundTrip()) {
        this.window = Math.min(this.window, FIRST_WINDOW)
      }
      const rate = profile[this.way]
      const most =
        rate === 0
          ? Number.POSITIVE_INFINITY
          : Math.ceil(((rate / 8) * profile.rtt + QUEUE) / SEGMENT)
      while (this.waiting.length > 0 && this.flying < Math.min(this.window, most)) {
        const bytes = this.waiting.shift()
        if (bytes !== undefined) {
          this.send(bytes, now, rate)
        }
      }
      if (this.waiting.length <= HELD) {
        this.held?.resume()
        this.held = null
      }
      this.fly()
      if (this.ended && this.waiting.length === 0 && this.flying === 0) {
        this.to.end()
      }
    }

    private send(bytes: Uint8Array, now: number, rate: number) {
      this.flying += 1
      this.sent = now
      const starts = Math.max(now, radio[this.way])
      const ends = starts + (rate === 0 ? 0 : ((bytes.length + HEADERS) * 8) / rate)
      radio[this.way] = ends
      const travels = () => profile.rtt / 2 + random() * profile.jitter
      let lands = ends + travels()
      if (random() < profile.loss) {
        // A round trip later once those behind it say so, else at the timeout.
        lands += this.waiting.length + this.flying > 3 ? profile.rtt + profile.jitter : roundTrip()
        this.window = Math.max(4, Math.floor(this.window / 2))
        this.slow = this.window
      }
      if (starts < out.to && lands > out.from) {
        lands = through(Math.max(starts, out.from), roundTrip(), RETRIES) + travels()
      }
      this.lands = Math.max(lands, this.lands)
      this.air.push({ bytes, lands: this.lands })
    }

    /** A timer for the next to land: one apiece could land two out of turn. */
    private fly() {
      const [next] = this.air
      if (this.flight !== null || next === undefined) {
        return
      }
      this.flight = setTimeout(
        () => {
          this.flight = null
          const now = performance.now()
          for (let [at] = this.air; at !== undefined && at.lands <= now; [at] = this.air) {
            this.air.shift()
            this.land(at.bytes)
          }
          this.fly()
        },
        Math.max(0, Math.ceil(next.lands - performance.now())),
      )
    }

    private land(bytes: Uint8Array) {
      if (this.dead) {
        return
      }
      this.to.write(bytes)
      passed[this.way] += bytes.length
      passed.last = performance.now()
      if (this.way === "down") {
        passed.lastDown = passed.last
      }
      setTimeout(() => {
        this.flying -= 1
        this.window += this.window < this.slow ? 1 : 1 / this.window
        this.pump()
      }, profile.rtt / 2)
    }
  }

  interface Conn {
    /** When it's through to the core. */
    readonly opens: number
    readonly up: Lane
    readonly down: Lane
    readonly phone: Outlet
    readonly core: Outlet
    readonly from: Phone
  }
  const conns = new Set<Conn>()

  const connect = (from: Phone): Conn => {
    const now = performance.now()
    const lost = random() < profile.loss ? OPENING : 0
    const opens = through(now + lost, OPENING, DIALS) + profile.rtt + random() * profile.jitter
    const [phone, core] = [new Outlet(), new Outlet()]
    return {
      opens,
      up: new Lane("up", opens, core),
      down: new Lane("down", opens, phone),
      phone,
      core,
      from,
    }
  }

  const server = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port: ports.listen,
    socket: {
      open: async (socket) => {
        const conn = connect(socket)
        socket.data = conn
        conns.add(conn)
        conn.phone.attach(socket)
        await Bun.sleep(conn.opens - performance.now())
        try {
          conn.core.attach(
            await Bun.connect({
              hostname: "127.0.0.1",
              port: ports.core,
              socket: {
                data: (from, bytes) => {
                  conn.down.push(bytes, from)
                },
                drain: () => {
                  conn.core.drain()
                },
                close: () => {
                  conn.down.end()
                },
              },
            }),
          )
        } catch {
          socket.end()
        }
      },
      data: (socket, bytes) => {
        socket.data.up.push(bytes, socket)
      },
      drain: (socket) => {
        socket.data.phone.drain()
      },
      close: (socket) => {
        conns.delete(socket.data)
        socket.data.up.end()
      },
    },
  })

  return {
    use: (next: Profile) => {
      profile = next
    },
    /** What has got through so far. */
    passed: () => ({ ...passed }),
    /** The same luck from here as every run begun with this: a small one's first few are all small. */
    deal: (seed: number) => {
      luck = (seed * 1_000_003) % 2_147_483_647
    },
    /** Nothing passes for so long, then it does. */
    drop: (ms: number) => {
      const now = performance.now()
      out = { from: now, to: now + ms }
    },
    /** The connections open now never pass another byte, and neither end is told. */
    silence: () => {
      for (const { up, down } of conns) {
        up.dead = true
        down.dead = true
      }
    },
    /** The connections open now are closed, what was on its way lost: as iOS does an app's it puts away. */
    cut: () => {
      for (const { up, down, core, from } of conns) {
        up.dead = true
        down.dead = true
        core.end()
        from.terminate()
      }
    },
    stop: () => {
      server.stop(true)
    },
  }
}

if (import.meta.main) {
  const [listen, core, name = "bar1"] = process.argv.slice(2)
  const profile = Object.entries(PROFILES).find(([n]) => n === name)?.[1]
  if (listen === undefined || core === undefined || profile === undefined) {
    throw new Error("usage: bun scripts/slow-link.ts <port> <core's port> [bar1 | lte | none]")
  }
  slowLink({ listen: Number(listen), core: Number(core) }, profile)
  console.log(`${listen} is ${core} over ${name}: ${JSON.stringify(profile)}`)
}
