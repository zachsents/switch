// What a Mac says of its host's sockets to the core while one of them has stopped sending, for its
// log and an error's record. Dec 30 a link held 130 KB unsent for 16 minutes while the core's frames
// came in on it and the bulk's socket beside it sent as usual; once the process was restarted,
// nothing could say why. Each socket is looked at twice, 5 s apart: `packets_out` and `re-tx` going
// up is the way there losing what's sent; neither moving is the kernel not sending; a `tx_win` of 0
// is the core's end not reading.
import { run } from "./pipes-seen.ts"

const LOOKS = "/usr/bin/nettop -x -n -m tcp -L 2 -s 5".split(" ")
const COLUMNS = "state,packets_in,bytes_in,packets_out,bytes_out,re-tx,rtt_avg,tx_win,P,C,R,W"
/** Two looks 5 s apart, and room for a busy Mac. */
const LOOKS_MS = 15_000

/** This process's sockets to the core at `url`: its two looks, then netstat's queues and flags. */
export const socketsSeen = async (url: string) => {
  if (process.platform !== "darwin") {
    return "sockets: not looked at here"
  }
  try {
    const to = new URL(url)
    const port = to.port || (to.protocol === "wss:" ? "443" : "80")
    const [looks, queues] = await Promise.all([
      run([...LOOKS, "-J", COLUMNS, "-p", String(process.pid)], LOOKS_MS),
      run(["/usr/sbin/netstat", "-anv", "-p", "tcp"]),
    ])
    const seen = looks
      .split("\n")
      .filter((l) => l.startsWith(",state") || new RegExp(`<->\\S+[:.]${port},`, "u").test(l))
    const held = queues
      .split("\n")
      .filter(
        (l) => l.startsWith("Proto") || (l.includes(`.${port} `) && l.includes(`:${process.pid} `)),
      )
    return [...seen, ...held.map((l) => l.replaceAll(/\s+/gu, " "))].join("\n")
  } catch (error) {
    return `sockets: ${String(error)}`
  }
}
