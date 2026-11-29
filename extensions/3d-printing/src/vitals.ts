// Whether the printers' sense works: each printer's session and the work done on its reports, read
// into the heartbeat (`printers.heartbeat`). A printer that's off or unreachable on the network
// (no answer, host down or unreachable, refused, the MQTT handshake timing out) is offline: said in
// the summary and its row, never the sense failing. `failing` is only the sense itself broken: a
// session refused for another reason (its access code, its config), work on reports that throws,
// finding moved printers that fails. Pure, given each printer's standing.
import { Heartbeat } from "./events.ts"

/** Offline less than this is a reconnect, not yet off or failing. */
export const GRACE_MS = 60_000
/** The heartbeat's cadence, from the ticker: it stops if the ticker does. */
export const BEAT_MS = 5 * 60_000
/** Nothing answers at its address, or nothing listens there: the printer is off, asleep without its
 * network, booting, or unplugged (Nov 29: all five lost power together, refused and timed out by turns). */
const OFF =
  /^No answer$|^Connection lost$|^Stopped reporting$|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE|connack timeout|[Hh]ost is down|No route to host/u

export interface Standing {
  readonly id: string
  readonly name: string
  readonly online: boolean
  /** Why its last session ended, or "" while one is up. */
  readonly problem: string
  /** How long it has been offline, in ms; 0 while online. */
  readonly downFor: number
  /** Work on its reports that threw, by part, until that part works again. */
  readonly errors: readonly string[]
}

const stateOf = (s: Standing): "online" | "connecting" | "off" | "down" => {
  if (s.online) {
    return "online"
  }
  if (s.downFor < GRACE_MS) {
    return "connecting"
  }
  return OFF.test(s.problem) ? "off" : "down"
}

/** The heartbeat for these printers and what else failed (finding moved printers), with its `failing`. */
export const heartbeat = (printers: readonly Standing[], others: readonly string[]) => {
  const rows = printers.map((s) => ({ ...s, state: stateOf(s) }))
  const failing = [
    ...rows.flatMap((r) => [
      ...(r.state === "down" ? [`${r.name}: ${r.problem || "No full report"}`] : []),
      ...r.errors.map((e) => `${r.name}: ${e}`),
    ]),
    ...others,
  ]
  const counts = new Map<string, number>()
  for (const r of rows) {
    counts.set(r.state, (counts.get(r.state) ?? 0) + 1)
  }
  const tally = [...counts].map(([state, n]) => `${n} ${state}`).join(", ")
  const line = failing.length === 0 ? null : failing.join("; ")
  const offline = rows
    .filter((r) => r.state === "off")
    .map((r) => `${r.name} offline: ${r.problem || "No answer"}`)
  const summary = [line ?? (tally || "No printers"), ...offline].join("; ")
  const draft = Heartbeat.make({
    entity: "sense:printers",
    summary,
    facts: {
      failing: line,
      printers: rows.map((r) => ({
        printer: r.id,
        name: r.name,
        state: r.state,
        ...(r.problem === "" || r.online ? {} : { problem: r.problem }),
        ...(r.errors.length === 0 ? {} : { errors: r.errors }),
      })),
    },
  })
  return { draft, failing: line }
}
