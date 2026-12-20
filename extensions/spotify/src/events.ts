// What Spotify tells the brain, so watches can fire on playback. Spotify pushes nothing to the Web
// API, so the player is polled (watch.ts).
import { Schema } from "effect"
import { defineEvent } from "switch-ext-kit"

import { Device, Item } from "./shape.ts"

// Each carries `account`, the connected account whose player it is, as the connection names it.

/** Something else is playing: a new track or episode. */
export const Playing = defineEvent(
  "spotify.playing",
  1,
  Schema.Struct({
    account: Schema.String,
    item: Item,
    device: Schema.NullOr(Device),
    context: Schema.NullOr(Schema.String),
  }),
)

/** Playback started or resumed. */
export const Started = defineEvent(
  "spotify.started",
  1,
  Schema.Struct({
    account: Schema.String,
    item: Schema.NullOr(Item),
    device: Schema.NullOr(Device),
  }),
)

/** Playback paused or stopped. */
export const Paused = defineEvent(
  "spotify.paused",
  1,
  Schema.Struct({
    account: Schema.String,
    item: Schema.NullOr(Item),
    device: Schema.NullOr(Device),
  }),
)

/** Playback moved to another device. */
export const DeviceChanged = defineEvent(
  "spotify.device",
  1,
  Schema.Struct({ account: Schema.String, device: Device, from: Schema.NullOr(Device) }),
)

/** It jumped within the same track or episode: a seek, or back to its start. */
export const Seeked = defineEvent(
  "spotify.seeked",
  1,
  Schema.Struct({ account: Schema.String, item: Item, progress_ms: Schema.Finite }),
)

/**
 * The players' reading works, or what's wrong with it now: from the polling loops every 5 minutes
 * and at once when `failing` changes, so it stops if they do. `failing`, `playing` and `device`
 * are across every account (`playing`: any is); `accounts` has each one's own.
 */
export const Heartbeat = defineEvent(
  "spotify.heartbeat",
  1,
  Schema.Struct({
    entity: Schema.Literal("sense:spotify"),
    summary: Schema.String,
    facts: Schema.Struct({
      failing: Schema.NullOr(Schema.String),
      playing: Schema.Boolean,
      device: Schema.NullOr(Schema.String),
      accounts: Schema.Array(
        Schema.Struct({
          account: Schema.String,
          failing: Schema.NullOr(Schema.String),
          /** The last read that failed for a moment (a 5xx, a reset), not yet failing. */
          missed: Schema.optionalKey(Schema.String),
          playing: Schema.Boolean,
          device: Schema.NullOr(Schema.String),
        }),
      ),
    }),
  }),
)

export const spotifyEvents = [Playing, Started, Paused, DeviceChanged, Seeked, Heartbeat]
