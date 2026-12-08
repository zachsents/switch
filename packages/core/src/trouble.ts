// Trouble in Switch itself goes to the agent, never into the user's chat. The user, Nov 23: "it
// should ping the agent who can leave an ask in my queue if he thinks i need to know about it. or
// better yet, he can simply ... figure it out and restore functionality and i'd never even know",
// and "the whole point of switchboard is that i wanna be messaged or shown what i'm actually needed
// for as a human being. anything else is just noise". Each cause is one surprise (Switchboard's
// surprises, core docs.md), counted while it's open; only a newly open one wakes its space.
import { openSurprises, resolveSurprise, troubledWith } from "@switch/autonomy"
import { Sessions } from "@switch/agent"
import { Brain, defineRead, HOME } from "@switch/brain"
import type { SpaceId, ThreadId } from "@switch/brain"
import { Effect } from "effect"

import { threadOf } from "./context.ts"

const PUSH = "push:"

export const troubled = (t: {
  readonly id: string
  readonly space: SpaceId
  /** The work it's about, whose next turn hears it too. */
  readonly thread?: ThreadId
  readonly text: string
}) =>
  Effect.gen(function* raising() {
    const sessions = yield* Sessions
    yield* troubledWith(
      {
        id: t.id,
        space: t.space,
        thread: t.thread ?? null,
        kind: "stopped",
        text: t.text,
        count: true,
      },
      { threadOf, kick: sessions.kick },
    )
  })

/**
 * A push that reached no phone: its line (an item's title, a reply's text) and why, never the key.
 * One surprise per cause.
 */
export const pushFailed = (space: SpaceId, line: string, reason: string) => {
  const why = reason.trim() === "" ? "no reason given" : reason.trim()
  const what = line.replaceAll(/\s+/gu, " ").trim()
  return troubled({
    id: `${PUSH}${why}`,
    space,
    text: `A push didn't reach the iPhone (${why}); the last was "${what}"`,
  }).pipe(Effect.ignore({ log: "Warn", message: "A failed push couldn't be raised" }))
}

/** The failed pushes still open. */
const openPushRead = defineRead("core/trouble/open-push", (db) =>
  openSurprises(db).filter((s) => s.id.startsWith(PUSH)),
)

/** A push got through: what kept them from it came right. */
export const pushWorks = Effect.gen(function* resolving() {
  const brain = yield* Brain
  const open = yield* brain.read(openPushRead)
  for (const s of open) {
    yield* resolveSurprise(s.id)
  }
})

const UNREACHABLE = "turn-host:unreachable"

/**
 * No turn host is heard (each machine that takes turns asleep, its link quiet): one surprise
 * naming them, while work waits. It closes once one takes a turn again (`machines` empty).
 */
export const turnHostsUnreachable = (machines: readonly string[]) =>
  (machines.length === 0
    ? resolveSurprise(UNREACHABLE)
    : troubledWith(
        {
          id: UNREACHABLE,
          space: HOME,
          thread: null,
          kind: "stopped",
          text: `No turn host is reachable: ${machines.join(", ")} not heard (asleep or its link quiet); turns wait for one`,
          count: true,
        },
        // Raised from where sessions place turns, so it can't kick one: its wake waits in the
        // record, and starts with the first host heard again (sessions look again every few seconds).
        { threadOf, kick: () => Effect.void },
      )
  ).pipe(Effect.ignore({ log: "Warn", message: "An unreachable turn host couldn't be raised" }))
