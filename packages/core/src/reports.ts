// Crash and hang reports from the apps, into the brain with what was on screen, as old Switchboard's
// iPhone sent MetricKit's with its trail. A client emits one over its socket. And which build each
// desktop runs, said once a launch (the iPhone says its own in `iphone.reported`).
import { defineEvent } from "@switch/brain"
import { Schema } from "effect"

export const ClientCrashed = defineEvent(
  "client.crashed",
  1,
  Schema.Struct({
    client: Schema.Literals(["iphone", "desktop"]),
    /** The install or machine. */
    device: Schema.String,
    kind: Schema.Literals(["crash", "hang", "error"]),
    build: Schema.String,
    /** When it happened, in ms. */
    at: Schema.Number,
    summary: Schema.String,
    /** What was on screen: the page and its space. */
    screen: Schema.String,
    /** The last steps before it, oldest first. */
    trail: Schema.Array(Schema.String),
    /** The raw report, clipped. */
    report: Schema.optionalKey(Schema.String),
    /** The app image's UUID, which names the build's dSYM (the iPhone's reports). */
    binary: Schema.optionalKey(Schema.String),
    /** The crashing or hung thread's stack, innermost first, as image and offset into its text. */
    frames: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({
          binaryName: Schema.String,
          binaryUUID: Schema.String,
          offset: Schema.Number,
        }),
      ),
    ),
  }),
)

export const ClientReported = defineEvent(
  "client.reported",
  1,
  Schema.Struct({
    client: Schema.Literal("desktop"),
    /** The machine. */
    device: Schema.String,
    build: Schema.String,
    /** The commit it was built from. */
    hash: Schema.String,
  }),
)

/**
 * How smooth the iPhone app runs, for finding what freezes it, and how long it waits on the network: a
 * main-thread stall's sampled stacks (`stall`), the frames of opening a space or scrolling (`frames`),
 * MetricKit's daily metrics (`metrics`), and each launch, return and page opened until it showed
 * something, and the latest (`net`). Timings, counts and code addresses only: no words of a message,
 * no names.
 */
export const ClientPerf = defineEvent(
  "client.perf",
  1,
  Schema.Struct({
    client: Schema.Literal("iphone"),
    /** The install. */
    device: Schema.String,
    kind: Schema.Literals(["stall", "frames", "metrics", "net"]),
    build: Schema.String,
    /** When it happened, in ms. */
    at: Schema.Number,
    /** The app image's UUID, which names the build's dSYM. */
    binary: Schema.optionalKey(Schema.String),
    /** What was measured, as the kind has it. */
    data: Schema.Unknown,
  }),
)

export const reportsConfig = {
  events: [ClientCrashed, ClientReported, ClientPerf],
  projections: [],
  commands: [],
}
