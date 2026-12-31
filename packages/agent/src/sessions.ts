// One live agent session per thread, on whichever provider the thread's model runs on (provider.ts).
// Edge cases follow T3 Code's ClaudeAdapterV2 and
// orchestrator (MIT, Copyright (c) 2026 T3 Tools Inc.): steer, interrupt, orphan cleanup,
// usage-limit auto-resume, 50 ms delta coalescing, idle compaction before the cache expires.
import { createHash } from "node:crypto"
import {
  Brain,
  bypassEvent,
  defineRead,
  isCompletion,
  spaceNamed,
  SpaceTagged,
  ThreadId,
} from "@switch/brain"
import type { Database } from "bun:sqlite"
import type { Incoming, ModelTag, Rejected, TurnId } from "@switch/brain"
import {
  Context,
  Deferred,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  Option,
  Queue,
  Semaphore,
  Stream,
} from "effect"

import { modelName } from "@switch/models"
import type { Profile, Subscription } from "@switch/models"

import { accountOf, allAccounts, reportAccount } from "./accounts.ts"
import { loginFound, programStarts } from "./claude.ts"
import type { CliMessage } from "./claude.ts"
import { delegation as makeDelegation } from "./delegate.ts"
import type { DelegateArgs, Delegation, TaskInfo, TaskStatus } from "./delegate.ts"
import {
  allThreads,
  CUT_OFF,
  LIMIT_OFF,
  MOVED,
  PAUSED,
  NOT_STARTED,
  REFRESHED,
  STOPPED,
  Delegate,
  getThread,
  itemsBefore,
  OpenThread,
  TaskDropped,
  TaskEnded,
  ThreadHalted,
  ThreadSession,
  ThreadStaged,
  ThreadBlocked,
  blockedBy,
  ThreadUpdates,
  ThreadWaiting,
  threadsWaiting,
  TurnEnded,
  TurnInjected,
  TurnBegun,
  TurnModel,
  TurnStarted,
  TurnSuggested,
  stillGoing,
  unfinished,
  endNote,
  taskEnd,
  waitingEvent,
  waitingFor,
  waitingRows,
} from "./events.ts"
import type { Permissions, Thread, ThreadStatus, TurnEnd as Ended, Waiting } from "./events.ts"
import { Hosts, NO_TURNS_AFTER_MS, providerOf, workOn, NoHost } from "./hosts.ts"
import { sameWork } from "./overlap.ts"
import type { Host, Machine, Window } from "./hosts.ts"
import { adapters, effortRefusal, inShare, overflowRoute, route } from "./route.ts"
import type { Share } from "./route.ts"
import type { Image, Runner } from "./provider.ts"
import { build, paysToRebuild, recent } from "./transcript.ts"
import { absorb, endOf, event, newTurn, owe, steerPriority, takesUp } from "./turn.ts"
import type { Running } from "./turn.ts"
import type { ReportsShape, Step } from "./slots.ts"

export interface SessionsConfig {
  /** Identity. A process keeps the system prompt it started with. */
  /** Who the agent is: read at each launch, so a change reaches the next process. */
  readonly system: Effect.Effect<string>
  /** Where the core serves `delegation`, as a session on `machine` reaches it. */
  readonly delegateUrl: (machine: Machine) => string
  /** The apps' tools, for every session. */
  readonly appsUrl?: (machine: Machine) => Effect.Effect<string>
  /** Apps a one-off run (`once`) doesn't see: about a work's own history, which it hasn't. */
  readonly worksOnly?: readonly string[]
  /** After identity at launch: the stable part of a thread's context, such as its memory. */
  readonly stable?: (thread: Thread) => Effect.Effect<string>
  /** Claude Code settings JSON for every session on `machine`: autonomy's hooks, its guard. */
  readonly settings?: (machine: Machine) => Effect.Effect<string>
  /** Folder for new top-level threads. */
  readonly cwd: string
  /** The thread's project folder on each machine that has it, by machine: its turns go there. */
  readonly folders?: (thread: Thread) => Effect.Effect<ReadonlyMap<string, string>>
  /** The subscription a tier ("heavy", "mid", "light") runs on now: the profile's. Claude when unset. */
  readonly provider?: () => Subscription
  readonly profile?: Effect.Effect<Profile>
  readonly model?: string
  /** The effort a turn takes when nothing says otherwise: the user's dial. */
  readonly effort?: Effect.Effect<string>
  /**
   * The subscription a turn moves to when every account of its own is at its limit, rather than
   * wait for one to reset (route.ts `overflowRoute`); null: it waits.
   */
  readonly overflow?: Effect.Effect<Subscription | null>
  /** A share of new tasks that run on another model while it lasts, when nothing names one. */
  readonly share?: Effect.Effect<Share | null>
  readonly permissions?: Permissions
  /** What goes before each message: what changed since the thread last looked, and now. */
  readonly delta?: (
    thread: Thread,
    text: string,
    options?: { readonly steering?: boolean; readonly step?: Step },
  ) => Effect.Effect<string>
  /** Starts what the delta before `text` asks models for, as the message arrives: `delta` takes it up. */
  readonly ahead?: (thread: ThreadId, text: string) => Effect.Effect<void>
  /** How long a process stays open after a turn. */
  readonly liveMs?: number
  readonly cacheTtlMs?: number
  /** Rebuilt just before the cache expires when at least this big. */
  readonly compactIdleTokens?: number
  /** Rebuilt right after a turn when at least this big, if that makes it enough smaller. */
  readonly compactTokens?: number
  /** Tokens of exchanges a rebuild keeps, newest first. */
  readonly keepTokens?: number
  /** Exchanges that keep their tool I/O in a rebuild. */
  readonly fullExchanges?: number
  /** Off: what a previous run left (cut turns, limits, broken sessions, idle timers) is left alone. */
  readonly recover?: boolean
  /**
   * Whether the core is stopping: no turn starts from then on (what's asked waits in the record for
   * the next core), and one its links' dropping cuts off stays running there, for the next to carry on.
   */
  readonly stopping?: () => boolean
  /**
   * Work for the user waits, as no account can take it: their words (`partway` false), or a turn
   * answering them that was cut off partway. They're told it waits until `resetAt` (claude/src/
   * turn.rs:512-538 `waiting`, said for each turn that couldn't start).
   */
  readonly waiting?: (
    thread: ThreadId,
    resetAt: number | null,
    partway: boolean,
    /** The waiting work's own: they're told once for it, across restarts. */
    key: string,
  ) => Effect.Effect<void>
  /** A task's report, read as its turn ends: why it goes back to the task first, or null. */
  readonly report?: ReportsShape["read"]
  /**
   * Work waits for machines not heard (asleep, their links quiet), and no other can take it: these,
   * said again as they change, and with none once nothing waits for one.
   */
  readonly unreachable?: (machines: readonly string[]) => Effect.Effect<void>
  /** How long a provider that doesn't answer is waited for (`PATIENCE`). */
  readonly patience?: Partial<Patience>
}

/**
 * How long a provider that doesn't answer is waited for. Dec 25: a Codex process lost its output and
 * never answered a steer, which held its thread's lock for 93 minutes; every wake, steer and cancel
 * of that thread waited on it, and the expectations' pass with them.
 */
export interface Patience {
  /** A program's start, to its first turn: then it's ended, and its work waits for another try. */
  readonly startMs: number
  /** A message's way to the program: then the thread goes on without its answer. */
  readonly sendMs: number
  /** A wake's or a steer's start: then whoever asked goes on, as it waits in the record. */
  readonly kickMs: number
  /** Stop's wait for what holds the thread: then its process is ended under it. */
  readonly lockMs: number
  /** A turn silent this long has its program asked whether it still answers (Runner `ping`). */
  readonly quietMs: number
  /** Its answer: two missed in a row, it's ended, and its turn carries on in a new one. */
  readonly answerMs: number
  /** A program whose output ended, to its exit: then it's ended. */
  readonly exitMs: number
}

const PATIENCE: Patience = {
  startMs: 180_000,
  sendMs: 75_000,
  kickMs: 30_000,
  lockMs: 10_000,
  quietMs: 120_000,
  answerMs: 60_000,
  exitMs: 30_000,
}

export interface SendOptions {
  /** These four only when it opens the thread. */
  readonly title?: string
  readonly cwd?: string
  readonly model?: string
  readonly permissions?: Permissions
  /** From this message on. */
  readonly effort?: string
  /** Close the process when the turn ends, rather than keep it live. */
  readonly once?: boolean
  /** Only if the one-shot completion actually runs on Codex, including overflow. */
  readonly codexEffort?: "low"
  /** A pinned account for a one-shot completion. */
  readonly account?: string
  /** Check the actual provider and model on each pick, including subscription overflow. */
  readonly eligibleAccounts?: (provider: Subscription, model: string) => ReadonlySet<string>
  /** A completion the core's server may run, while it has a place for one. */
  readonly onServer?: boolean
  /** Images the message carries, for the model to see. */
  readonly images?: readonly Image[]
  /** For the agent beside the user's words, not one of them: in the message's delta block. */
  readonly note?: string
  /**
   * The senses start it: with no words of the user's (only a `note`), it's recorded as theirs, so
   * nothing shows it running, as a check's fix turn.
   */
  readonly sensed?: boolean
  /**
   * Derived from what it answers (an event's seq): it's recorded before it starts, so a restart
   * can't lose it, and sending it again does nothing.
   */
  readonly id?: string
  /** `warm`'s: the words the message will be sent with. */
  readonly ahead?: string
}

export interface SessionsShape {
  /** Starts a turn, or steers the running one. Resolves with the turn's id once it's sent. */
  readonly send: (
    thread: ThreadId,
    text: string,
    options?: SendOptions,
  ) => Effect.Effect<TurnId, NoHost | Rejected>
  /**
   * Opens the thread and starts its process ahead of a message, so the message doesn't wait for it;
   * with the message's words (`ahead`), what its delta asks models for too, unless it joins a turn.
   */
  readonly warm: (thread: ThreadId, options?: SendOptions) => Effect.Effect<void, NoHost | Rejected>
  /**
   * A "wake" item: after the step under way of a running turn, or a turn of its own. Its text
   * stays in the turn unless it's `owed`: it bears on the user's words, so the chat gets it. One
   * the senses woke (`sensed`) is Switchboard's wake role; any other (an answer, a task's end, an
   * expectation) comes back to the work as a steer did there.
   */
  readonly wake: (
    thread: ThreadId,
    text: string,
    from?: "owed" | "sensed" | "steer",
    /** As SendOptions has it; a fresh one when unset. */
    id?: string,
  ) => Effect.Effect<void, NoHost | Rejected>
  /**
   * Starts what waits for the thread in the record (`waitingEvent`), or joins it to its running turn.
   * It returns after `kickMs` whether or not that's done: it goes on by itself, and what it doesn't
   * take waits in the record for the next.
   */
  readonly kick: (thread: ThreadId) => Effect.Effect<void>
  readonly interrupt: (thread: ThreadId) => Effect.Effect<void>
  /**
   * The user's Stop, or a task's cancel: interrupts its running turn; with none running (paused for
   * an update, or cut and waiting to carry on), it ends in the record and nothing carries it on.
   */
  readonly stop: (thread: ThreadId) => Effect.Effect<void>
  /** Whether the thread's step under way is one the senses woke, with no words of the user's. */
  readonly woken: (thread: ThreadId) => boolean
  /** Whether the thread's step under way answers the user's words: only such a step's text is posted. */
  readonly answering: (thread: ThreadId) => boolean
  /** Rebuilds the session from the brain's record. */
  readonly compact: (thread: ThreadId) => Effect.Effect<void>
  readonly ended: (turn: TurnId) => Effect.Effect<Ended>
  /** The delegation MCP route, served at `delegateUrl`. */
  readonly delegation: (request: Request) => Promise<Response>
  /** delegate_task as `parent` calls it: a call moved off a conversation goes to a task so (core's pace.ts). */
  readonly delegate: (parent: ThreadId, args: DelegateArgs) => Effect.Effect<TaskInfo, string>
  /**
   * Marks a host at its usage limit until `until`, as a turn hitting one does: threads running on
   * it stop and carry on on another host, and the host comes back once the limit lifts.
   */
  readonly limit: (host: string, until: number) => Effect.Effect<void>
  /**
   * Pauses every running turn for an update, just before the deploy restarts the core: each ends
   * as paused, not the user's Stop, and the next core carries it on. Resolves with how many.
   */
  readonly pause: Effect.Effect<number>
  /**
   * Another model profile was selected: each turn under way on a provider it no longer runs on is
   * paused as for an update and carries on at once on the new one (from the record where its
   * session can't go), and what waits for a host starts. The user, Nov 23: "if i switch back to
   * claude, it should move all existing work over too. similar to a redeploy".
   */
  readonly move: Effect.Effect<void>
}

const DELTA_OPEN = "<brain-delta>\n"
const DELTA_CLOSE = "\n</brain-delta>"

const deltaBlock = (inside: string) => `${DELTA_OPEN}${inside}${DELTA_CLOSE}`

const SYSTEM = `
A message may open with a <brain-delta> block: what changed elsewhere since you last looked, or what came up while you worked, including delegated tasks ending, and which of the user's words were dictated. Use what bears on the work; ignore the rest silently. Its Now line is the time as the message came: never run date to learn it or put date before a command, unless the work itself needs the time since.`

const kindOf = (b: unknown) => (typeof b === "object" && b !== null && "kind" in b ? b.kind : null)
const wordsOf = (b: unknown) =>
  typeof b === "object" && b !== null && "text" in b && typeof b.text === "string"
    ? b.text.trim()
    : ""
const sensedWake = (b: unknown) =>
  kindOf(b) === "wake" && typeof b === "object" && b !== null && "sensed" in b && b.sensed === true
const sensedStart = (b: unknown) =>
  kindOf(b) === "user" && typeof b === "object" && b !== null && "sensed" in b && b.sensed === true
/** The user's words a carried-on reply is owed to, as its start or wake recorded them. */
const owesOf = (b: unknown) =>
  typeof b === "object" && b !== null && "owes" in b && typeof b.owes === "string"
    ? b.owes.trim()
    : ""

interface Cut {
  readonly from: "owed" | "sensed" | "steer"
  /** The user's words it was answering: a turn cut before its process read them carries them on. */
  readonly words: string
  /**
   * What woke it (a wake's notes, at its start or joining it): a turn cut before its process read
   * them carries them on too, or the carry-on never hears why it ran.
   */
  readonly woke: string
}

/** Where a carry-on's note says what woke the turn it carries on, after its words. */
const WOKE = "\nWhat woke it:\n"

const wakeField = (b: unknown) =>
  typeof b === "object" && b !== null && "wake" in b && typeof b.wake === "string"
    ? b.wake.trim()
    : ""

/** A wake joining a turn is recorded in its delta block (`deltaBlock`); a reminder back into it isn't one. */
const injectedWake = (b: unknown) => {
  const text = wordsOf(b)
  if (!text.startsWith(DELTA_OPEN) || !text.endsWith(DELTA_CLOSE)) {
    return ""
  }
  return text.slice(DELTA_OPEN.length, text.length - DELTA_CLOSE.length).trim()
}

/**
 * The wake behind one item: a start's or a steer's notes, or a wake joining the turn. A carry-on's
 * own is the wake of the turn it carried on, so a turn cut twice still carries the first one's.
 */
const wakeOf = (b: unknown) => {
  const wake = kindOf(b) === "wake" ? injectedWake(b) : wakeField(b)
  if (!CARRIED.some((c) => wake.startsWith(c))) {
    return wake
  }
  const at = wake.indexOf(WOKE)
  return at === -1 ? "" : wake.slice(at + WOKE.length).trim()
}

/**
 * What a cut turn was, by its items: answering the user (their words began it or a steer of theirs
 * joined), woken by the senses (a sensed wake, none of their words), or another wake.
 */
const cutAs = (db: Database, turn: TurnId): Cut => {
  const said = db
    .query<{ body: string }, [string]>(
      `SELECT i.body FROM turn_spans span JOIN thread_items i ON i.thread = span.thread
         AND i.seq BETWEEN span.first AND span.last
       WHERE span.turn = ? AND i.turn = span.turn ORDER BY i.seq`,
    )
    .all(turn)
    .map((r): unknown => JSON.parse(r.body))
  const theirs = said.filter(
    (b) => (kindOf(b) === "user" && wordsOf(b) !== "") || kindOf(b) === "steer",
  )
  // A reply carried on before owes the words it was owed to still, cut again or not.
  const owed = said.map(owesOf).filter((w) => w !== "")
  const woke = [...new Set(said.map(wakeOf).filter((w) => w !== ""))].join("\n")
  if (theirs.length > 0 || owed.length > 0) {
    const words = [...new Set([...owed, ...theirs.map(wordsOf)])].filter((w) => w !== "")
    return { from: "owed", words: words.join("\n\n"), woke }
  }
  return {
    from: said.some(sensedWake) || said.some(sensedStart) ? "sensed" : "steer",
    words: "",
    woke,
  }
}

// A turn a usage limit cut off carries on in a turn that shows nothing of its own (its words go in
// its brain delta, as Switchboard's `carrying_on` went after the context: claude/src/turn.rs:541-551).
const LIMIT_CUT =
  "Your last turn was cut off partway by a usage limit and carries on here. Pick up where you left off, without redoing what's done."
// A turn cut off from outside (a restart, a stray reap) carries on in its session: Switchboard's
// runner did, and a cut turn otherwise ends failed and is never picked up again.
const CUT = "Your last turn was cut off when its host restarted. Pick up where it left off."
// A turn the deploy paused (ship.sh) carries on the same way once the updated core is live; what
// it started outside the turn went with the old core's processes.
const PAUSE =
  "Your last turn was paused for an update to Switch, which is live now. Anything you left running (background commands, servers, watchers) may have stopped: check before carrying on. Pick up where it left off."
// A turn whose login turned out signed out carries on the same way on another account.
const SIGNED_OUT_CUT =
  "Your last turn's account turned out to be signed out, and it carries on here on another. Pick up where it left off."
// A turn its machine couldn't start the program for carries on the same way on another host.
const NOT_STARTED_CUT =
  "Your last turn couldn't start on its machine (its agent program didn't run there), and it carries on here on another. Pick up where it left off."
// A turn its login's token refresh cut off carries on the same way, on the new token.
const REFRESH_CUT =
  "Your last turn was cut off when its account's sign-in token was refreshed, and carries on here on the new one. Pick up where it left off."
// A turn moved to another profile carries on the same way, at once (`move`).
const MOVE =
  "Your last turn was moved to another model profile partway, and carries on here. Pick up where it left off, without redoing what's done."
/** What a carried-on turn's wake opens with. */
const CARRIED = [LIMIT_CUT, CUT, PAUSE, MOVE, SIGNED_OUT_CUT, REFRESH_CUT, NOT_STARTED_CUT]
/** A process ended by SIGTERM or SIGKILL, or with its host's link (remote.ts ends those with -1). */
const SIGNALLED = new Set([143, 137, -1])
/** How long after the start work waiting for a host is first looked at: a cut turn's carry-on waits so the core serves its tools first. */
const WAIT_RETRY = "5 seconds"
/** How often waiting work looks again with no change heard (`drain`), give or take a tenth. */
const WAIT_LOOK = 60_000
/** How many waiting threads a drain starts at once: their sessions launch side by side, without a burst of a dozen hitting the core and hosts together. */
const DRAIN_STARTS = 4
/** How long work finds every host at a limit before they're told it waits: a machine linking back in may still take it. */
const LIMIT_GRACE = 30_000
/** Cut-offs in a row a thread carries on from; then it fails, so a turn that kills its host can't loop. */
const MAX_CUTS = 3
const MINUTE = 60_000
/** How often a host held out for its machine's trouble is looked at again (`holdUntil`). */
const HELD_LOOK = 5 * MINUTE
/** Why a host is held out when its machine can't start the agent's program. */
const CANT_START = "Can't start"

/** Whether the host's machine starts its program now; null for a provider that can't be asked. */
const startsThere = (host: Host) =>
  providerOf(host) === "claude" ? programStarts(host) : Effect.succeed(null)

/**
 * The turns in a row whose process was cut off under a running core (a turn that kills its host),
 * by the record. A core's own restart cuts what it ran from outside (its recovery records those, at
 * 0 ms) and is no turn's doing: it neither counts nor breaks the run. Any other end breaks it. Nov
 * 23 (331776eb) counted every interrupted end since the last other one, restarts and pauses
 * included, and applied it in recovery too: a deploy's pause and a crash loop's restarts left
 * running tasks ended for good with no carry-on (Dec 1, seven tasks after four restarts).
 */
const cutsInARow = (db: Database, thread: ThreadId) => {
  const ends = db
    .query<{ result: string; ms: number }, [string]>(
      `SELECT json_extract(payload, '$.result') AS result, json_extract(payload, '$.ms') AS ms
       FROM events WHERE type = 'turn.ended' AND json_extract(payload, '$.thread') = ?
       ORDER BY seq DESC LIMIT 20`,
    )
    .all(thread)
  let n = 0
  for (const e of ends) {
    const cut = e.result === CUT_OFF || e.result === REFRESHED
    if (!cut) {
      break
    }
    if (e.ms > 0) {
      n += 1
    }
  }
  return n
}

// A login that isn't signed in, as a turn on it ends.
const SIGNED_OUT =
  /isn't signed in|not logged in|please run \/login|invalid api key|authentication required|failed to authenticate|oauth session expired/iu
// Claude Code finding no login where it keeps one, before asking Claude anything: a read of the
// Keychain that failed once says this too, while the login is fine.
const NO_LOGIN_FOUND = /not logged in/iu

/** Whether the thread's last turn before this one also failed on a login that was signed out. */
const signedOutBefore = (db: Database, thread: ThreadId) => {
  const last = db
    .query<{ status: string; result: string }, [string]>(
      `SELECT json_extract(payload, '$.status') AS status, json_extract(payload, '$.result') AS result
       FROM events WHERE type = 'turn.ended' AND json_extract(payload, '$.thread') = ?
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(thread)
  return last !== null && last.status === "failed" && SIGNED_OUT.test(last.result)
}

/** What a turn that ended this way carries on with, if it does. */
const carryWhy = (db: Database, thread: ThreadId, end: Pick<Ended, "status" | "result">) => {
  if (end.result === PAUSED) {
    return PAUSE
  }
  if (end.status === "limited") {
    return LIMIT_CUT
  }
  // Its login was signed out: another account takes it, once, so a turn every login fails on
  // ends rather than going round.
  if (end.status === "failed" && SIGNED_OUT.test(end.result)) {
    return signedOutBefore(db, thread) ? null : SIGNED_OUT_CUT
  }
  if (end.status !== "interrupted") {
    return null
  }
  if (end.result === MOVED) {
    return MOVE
  }
  if (end.result === NOT_STARTED) {
    return NOT_STARTED_CUT
  }
  if (end.result === LIMIT_OFF) {
    return LIMIT_CUT
  }
  // Whether a cut process carries on, the reader decided as it ended it (`cutsInARow`).
  if (end.result === REFRESHED) {
    return cutsInARow(db, thread) >= MAX_CUTS ? null : REFRESH_CUT
  }
  return end.result === CUT_OFF ? CUT : null
}

/**
 * A cut turn's carry-on, as it waits in the record: it carries on as what it was. One answering the
 * user still owes them its reply; one the senses woke stays woken, as a cut turn was picked up in its
 * own work and role there (claude/src/main.rs: 316-326 `resume`, a steer in that work; 484-490
 * `work_role`); any other comes back as it came. Their words go with it, in its note and as what it
 * owes, and so does what woke it: a turn cut as it started may never have reached its session (Nov
 * 30: a triage wake cut 46 s in, before its session read it, carried on with no word of why it ran
 * and was lost), and one cut again owes them still. It starts once a host can take it (`kick`, `drain`).
 */
const carryEvent = (thread: ThreadId, key: string, cut: Cut, why: string) =>
  waitingEvent(`carry:${key}`, {
    thread,
    text: "",
    note: [
      why,
      ...(cut.words === "" ? [] : [`The user's words it was answering:\n${cut.words}`]),
      ...(cut.woke === "" ? [] : [WOKE.trim(), cut.woke]),
    ].join("\n"),
    from: cut.from,
    ...(cut.from === "owed" && cut.words !== "" && { owes: cut.words }),
  })

const hasWork = (w: Waiting) =>
  w.text.trim() !== "" || w.note.trim() !== "" || (w.images ?? []).length > 0

/** What waited and what comes now, as one turn's: their words, the notes, images, effort and kind. */
const merged = (queued: readonly Waiting[], own: Waiting) => {
  const all = hasWork(own) ? [...queued, own] : queued
  let from: Cut["from"] = "steer"
  if (all.some((w) => w.from === "owed" || w.text.trim() !== "")) {
    from = "owed"
  } else if (all.length > 0 && all.every((w) => w.from === "sensed")) {
    from = "sensed"
  }
  return {
    text: all
      .map((w) => w.text.trim())
      .filter((x) => x !== "")
      .join("\n\n"),
    wakeText: all
      .map((w) => w.note.trim())
      .filter((x) => x !== "")
      .join("\n"),
    images: all.flatMap((w) => w.images ?? []),
    effort: own.effort ?? queued.findLast((w) => w.effort !== undefined)?.effort,
    from,
    owes: [...new Set(all.map((w) => (w.owes ?? "").trim()).filter((x) => x !== ""))].join("\n\n"),
  }
}

/** Their words waiting, or a reply cut off partway that waits: they're told it waits. */
const partwayOf = (w: Waiting) =>
  w.text.trim() === "" && w.from === "owed" && CARRIED.some((c) => w.note.startsWith(c))

const DEFAULT_PERMISSIONS: Permissions = {
  tools: ["Bash", "Read", "Edit", "Write", "Glob", "Grep", "WebFetch", "WebSearch"],
  mode: "bypassPermissions",
  delegate: true,
}

/** A space's chat has a message box to suggest into: Claude Code's prompt suggestions are on. */
const suggests = (thread: ThreadId, once: boolean) => thread.startsWith("space:") && !once

interface Live {
  readonly thread: ThreadId
  readonly once: boolean
  readonly host: Host
  readonly session: string
  readonly runner: Runner
  turn: Running | null
  stderr: string
  /** Whether its program said anything yet: one that exits before a word may never have started. */
  heard: boolean
  /** When it last said anything, or answered; and whether what it said is being taken in now. */
  heardAt: number
  handling: boolean
  /** Its exit code, once it's gone: a turn begun on it after that ends at once (`gone`). */
  code: number | null
  effort: string
  /** The model id it runs, as its provider names it. */
  readonly model: string
  /** That model's exact id, as its stream last said it. */
  resolved: string | null
}

/** What the agent writes on `live` is tagged with: the model, provider and account. */
const tagOf = (live: Live, id: string): ModelTag => ({
  id,
  name: modelName(id),
  provider: providerOf(live.host),
  account: live.host.id,
})

/** A tier or alias names no exact model until the stream says one; "default" names none. */
const knownModel = (live: Live) => live.resolved ?? (live.model === "default" ? null : live.model)

/** The turn's `turn.model` when its model is newly known or changed, else none. */
const retag = (live: Live, t: Running): Incoming[] => {
  const id = t.model ?? (t.tagged === null ? knownModel(live) : null)
  if (t.model !== null) {
    live.resolved = t.model
  }
  if (id === null || id === t.tagged) {
    return []
  }
  t.tagged = id
  t.n += 1
  return [
    event(`${t.id}:model:${String(t.n)}`, TurnModel.type, {
      thread: live.thread,
      turn: t.id,
      model: tagOf(live, id),
    }),
  ]
}

/** The turn's `turn.begun`, once, when its program says it took it up. */
const begins = (live: Live, t: Running, batch: readonly CliMessage[]): Incoming[] => {
  if (t.begun || live.once || !takesUp(t, batch)) {
    return []
  }
  t.begun = true
  return [event(`${t.id}:begun`, TurnBegun.type, { thread: live.thread, turn: t.id })]
}

const secs = (ms: number) => Math.round(ms / 1000)

const claudeOnly = (): Subscription => "claude"

/** A session on a lapsing token takes no new turn with less than this left of it. */
const FRESH_MS = 2 * 60 * MINUTE

/** A turn's start this slow is logged with where its time went. */
const SLOW_START_MS = 5000
/**
 * One slow start is a warning (a host busy for a moment, right after a deploy); one this slow, or
 * SLOW_STARTS of them within SLOW_SPAN_MS, is an error.
 */
const VERY_SLOW_START_MS = 30_000
const SLOW_STARTS = 3
const SLOW_SPAN_MS = 10 * MINUTE

/**
 * What a turn's start holds up: a reply the user waits for, or work in the background: a space's
 * wake, a task, a completion.
 */
export type StartKind = "reply" | "wake" | "task" | "completion"

/**
 * What to say of each slow start: a warning, or an error when it's very slow or they keep coming.
 * Every kind counts, as a machine too busy for tasks is too busy for replies, and the error says
 * whether a reply was among them (Dec 21: two tasks' 30 and 18 s and a wake's 6 s read as chat
 * replies starting late).
 */
export const slowStarts = () => {
  let late: { readonly at: number; readonly kind: StartKind }[] = []
  // Without its kind it isn't counted: a wait for the lock is, with the start that held it.
  return (ms: number, text: string, kind: StartKind | null, now = Date.now()) => {
    if (kind !== null) {
      late = [...late.filter((s) => now - s.at < SLOW_SPAN_MS), { at: now, kind }]
    }
    if (ms >= VERY_SLOW_START_MS) {
      return {
        error: true,
        text: `A turn's start took over ${VERY_SLOW_START_MS / 1000} s: ${text}`,
      }
    }
    if (kind !== null && late.length >= SLOW_STARTS) {
      const kinds = [...new Set(late.map((s) => s.kind))].toSorted()
      late = []
      return {
        error: true,
        text: `${kinds.includes("reply") ? "Replies" : "Background turns"} keep starting slowly: ${SLOW_STARTS} within ${SLOW_SPAN_MS / MINUTE} min (${kinds.join(", ")}), the last ${text}`,
      }
    }
    return { error: false, text }
  }
}

/** Where a turn's start spent its time, in ms by step. */
type Steps = Map<string, number>

const timed = <A, E, R>(steps: Steps, name: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const t0 = performance.now()
    return Effect.ensuring(
      effect,
      Effect.sync(() => {
        steps.set(name, (steps.get(name) ?? 0) + performance.now() - t0)
      }),
    )
  })

/** `host`, its calls to its machine and its login timed into `steps`. */
const timedHost = (host: Host, steps: Steps): Host => ({
  ...host,
  ...(host.token !== undefined && { token: timed(steps, "token", host.token) }),
  machine: {
    ...host.machine,
    spawn: (argv, options) => timed(steps, "spawn", host.machine.spawn(argv, options)),
    writeFile: (file, text, secret) =>
      timed(steps, "write", host.machine.writeFile(file, text, secret)),
    exists: (file) => timed(steps, "exists", host.machine.exists(file)),
    realpath: (dir) => timed(steps, "realpath", host.machine.realpath(dir)),
  },
})

/** The start's own steps, each outside the others: launch's (realpath, spawn) are inside it. */
const OUTER = new Set([
  "thread",
  "waiting",
  "timer",
  "folders",
  "model",
  "pick",
  "fresh",
  "close",
  "launch",
  "effort",
  "delta",
  "begin",
])

/**
 * The folder a session starts in on `m`: `wanted` resolved, else its home. A machine that left
 * the first ask unanswered (asleep) isn't asked again: its home as given.
 */
const folderOn = (m: Host["machine"], wanted: string) =>
  Effect.gen(function* resolving() {
    return (
      (yield* m.realpath(wanted)) ??
      (m.reachable?.() === false ? null : yield* m.realpath(m.home)) ??
      m.home
    )
  })

/** The steps' times, and what none of them covers (`other`) once it's half a second or more. */
const stepsText = (steps: Steps, total?: number) => {
  const covered = [...steps].reduce((sum, [name, ms]) => sum + (OUTER.has(name) ? ms : 0), 0)
  const rest = total === undefined ? 0 : total - covered
  return [...steps, ...(rest >= 500 ? [["other", rest] as const] : [])]
    .map(([name, ms]) => `${name} ${(ms / 1000).toFixed(1)}`)
    .join(", ")
}

/**
 * Whether the login a session started on has a newer token now. A Claude refresh revokes the
 * access token it replaces, so such a session is refused as signed out though its login isn't.
 */
const superseded = (live: Live) =>
  live.runner.until === undefined || live.host.token === undefined
    ? Effect.succeed(false)
    : live.host.token.pipe(Effect.map((c) => c !== null && c.until !== live.runner.until))

/**
 * A turn's end as it's recorded: one refused as signed out on a token its login has replaced since
 * is only cut off by the refresh, and carries on on the new token.
 */
const refreshedEnd = (live: Live, end: Ended) =>
  end.status === "failed" && SIGNED_OUT.test(end.result)
    ? Effect.map(superseded(live), (stale): Ended =>
        stale ? { ...end, status: "interrupted", result: REFRESHED } : end,
      )
    : Effect.succeed(end)

// The API refused the session itself (a bad id in it, say): every turn on it fails the same way.
const BROKEN_SESSION = /API Error: 400 messages\./u

const TASK_STATUS: Readonly<Record<ThreadStatus, TaskStatus>> = {
  idle: "queued",
  running: "running",
  done: "completed",
  waiting: "waiting",
  limited: "waiting",
  interrupted: "cancelled",
  failed: "failed",
}

/** A task as task_status and delegate_task answer it. */
export const info = (t: Thread): TaskInfo => ({
  taskId: t.thread,
  title: t.title,
  status: TASK_STATUS[t.status],
  summary: t.result,
  costUsd: t.costUsd,
  ...(t.permissions.effort === undefined ? {} : { effort: t.permissions.effort }),
  link: `switchboard://thread/${t.thread}`,
})

// The session's reads of the brain, by name (reads.ts), so they run in a reader thread.
const threadRead = defineRead(
  "agent/sessions/thread",
  (db, thread: ThreadId) => getThread(db, thread),
  { urgent: true },
)
const allThreadsRead = defineRead("agent/sessions/all-threads", (db) => allThreads(db))
const childrenRead = defineRead("agent/sessions/children", (db, task: ThreadId) =>
  allThreads(db).filter((c) => c.parent === task),
)
const historyRead = defineRead(
  "agent/sessions/history",
  (db, thread: ThreadId, full: number, budget: number) =>
    build(
      recent((before, limit) => itemsBefore(db, thread, before, limit), { full, budget }),
      {
        full,
      },
    ),
  { urgent: "heavy" },
)
/** How many characters of the record a rebuild would keep. */
const rebuiltRead = defineRead(
  "agent/sessions/rebuilt",
  (db, thread: ThreadId, full: number, budget: number) =>
    recent((before, limit) => itemsBefore(db, thread, before, limit), { full, budget }).chars,
)
const taskEndRead = defineRead(
  "agent/sessions/task-end",
  (db, task: ThreadId, status: string, turn: string) => taskEnd(db, task, status, turn),
)
// When a task was opened, from its delegation's command id, kept after its thread's row is gone.
const openedRead = defineRead("agent/sessions/opened", (db, task: ThreadId) => {
  const row = db
    .query<{ time: number }, [string]>(
      "SELECT e.time FROM commands c JOIN events e ON e.seq = c.seq WHERE c.id = ?",
    )
    .get(`delegate:${task}`)
  return row ? row.time : null
})
// Who may cancel a task besides its parent: a thread above it, or its space's own thread (Dec 8:
// the supervisor wakes the space a task is in to cancel a duplicate, and a task's parent may be
// another task or a reflection's work).
const mayCancelRead = defineRead(
  "agent/sessions/may-cancel",
  (db, by: ThreadId, task: ThreadId) => {
    const parent = db.query<{ parent: string | null }, [string]>(
      "SELECT parent FROM threads WHERE thread = ?",
    )
    const filed = db.query<{ home: string | null }, [string]>(
      "SELECT home FROM thread_spaces WHERE thread = ?",
    )
    let space: string | null = null
    let at: string | null = parent.get(task)?.parent ?? null
    for (let hops = 0; at !== null && hops < 12; hops += 1) {
      if (at === by) {
        return true
      }
      if (space === null) {
        const home = filed.get(at)?.home ?? null
        if (at.startsWith("space:")) {
          space = at
        } else if (home !== null) {
          space = `space:${home}`
        }
      }
      at = parent.get(at)?.parent ?? null
    }
    const own = filed.get(task)?.home ?? null
    return (own === null ? space : `space:${own}`) === by
  },
)
const blockRead = defineRead("agent/sessions/block", blockedBy)
const unfinishedRead = defineRead("agent/sessions/unfinished", (db, thread: ThreadId) =>
  unfinished(db, thread),
)
const stillGoingRead = defineRead("agent/sessions/still-going", (db, thread: ThreadId) =>
  stillGoing(db, thread),
)
const cutsInARowRead = defineRead("agent/sessions/cuts-in-a-row", (db, thread: ThreadId) =>
  cutsInARow(db, thread),
)
const waitingRowsRead = defineRead(
  "agent/sessions/waiting-rows",
  (db, thread: ThreadId) => waitingRows(db, thread),
  { urgent: true },
)
const waitingForRead = defineRead("agent/sessions/waiting-for", (db, thread: ThreadId) =>
  waitingFor(db, thread),
)
const threadsWaitingRead = defineRead("agent/sessions/threads-waiting", (db) => threadsWaiting(db))
const accountsRead = defineRead("agent/sessions/accounts", (db) => allAccounts(db))
const spaceNamedRead = defineRead("agent/sessions/space-named", (db, given: string) =>
  spaceNamed(db, given),
)

/**
 * What a turn's end reads for its one write: a task's end, as its parent hears of it (`task`, null
 * when it wakes no parent), and the cut a turn that carries on carries on as (`thread`, null for a
 * one-off session that never carries on).
 */
const endRead = defineRead(
  "agent/sessions/end",
  (db, task: ThreadId | null, thread: ThreadId | null, turn: TurnId, end: Ended) => {
    // A pause's carry-on is the next core's (`recoverThread`): this one, about to stop, would start
    // it only to cut it.
    const why = thread === null || end.result === PAUSED ? null : carryWhy(db, thread, end)
    return {
      ended: task === null ? null : taskEnd(db, task, end.status, turn),
      carry: why === null ? null : { why, cut: cutAs(db, turn) },
    }
  },
)

/** A turn's end, by the record. */
const turnEndedRead = defineRead("agent/sessions/turn-ended", (db, turn: TurnId) => {
  const row = db
    .query<{ payload: string }, [string]>(
      "SELECT payload FROM events WHERE type = 'turn.ended' AND json_extract(payload, '$.turn') = ?",
    )
    .get(turn)
  return row ? TurnEnded.decode(JSON.parse(row.payload)) : null
})

/**
 * A new task that's the same work as one already running (`sameWork`), unless it's a retry of
 * itself (`id` is there), its parent is gone, or it says how it differs (`separate`).
 */
const sameRead = defineRead(
  "agent/sessions/same-work",
  (
    db,
    parent: ThreadId,
    id: ThreadId,
    separate: boolean,
    cwd: string | null,
    title: string,
    task: string,
  ) => {
    const from = getThread(db, parent)
    if (getThread(db, id) !== null || from === null || separate) {
      return null
    }
    return sameWork(db, cwd ?? from.cwd, title, task, id, parent)
  },
)

/** A turn the run before left (cut as it stopped, or paused for this core): its carry-on, as an end's. */
const carriedRead = defineRead(
  "agent/sessions/carried",
  (db, thread: ThreadId, turn: TurnId, end: Pick<Ended, "status" | "result">) => {
    const why = carryWhy(db, thread, end)
    return why === null ? [] : [carryEvent(thread, turn, cutAs(db, turn), why)]
  },
)

const makeSessions = Effect.fnUntraced(function* makeSessions(config: SessionsConfig) {
  const brain = yield* Brain
  const hosts = yield* Hosts
  const fibers = yield* FiberSet.make()
  const fork = <A, E>(effect: Effect.Effect<A, E>) =>
    FiberSet.run(fibers, Effect.catchCause(effect, Effect.logError))

  const liveMs = config.liveMs ?? 10 * MINUTE
  const ttl = config.cacheTtlMs ?? 60 * MINUTE
  const compactIdleTokens = config.compactIdleTokens ?? 60_000
  // From replaying three days of the busiest spaces' turns (Nov 23): reads of the live session cost
  // most, so each 20k less kept saves 5 to 9%, and the threshold barely moves the bill between 200k
  // and 300k. 80k is the least that kept more exchanges than 100k with old wakes' whole deltas did,
  // in every big space; at 60k, one long exchange shut out all older ones.
  const compactTokens = config.compactTokens ?? 250_000
  const keepTokens = config.keepTokens ?? 80_000
  const full = config.fullExchanges ?? 3
  const defaultEffort = config.effort ?? Effect.succeed("medium")
  const overflowTo = config.overflow ?? Effect.succeed(null)
  const shareNow = config.share ?? Effect.succeed(null)
  const providerNow = config.provider ?? claudeOnly
  const selection = (model: string) => {
    if (config.profile) {
      return config.profile.pipe(Effect.map((profile) => route(model, profile)))
    }
    return Effect.sync(() => route(model, providerNow()))
  }

  // Whether an account of `model`'s subscription is up with room: a share goes only where it has.
  const roomFor = (model: string) =>
    Effect.gen(function* rooming() {
      const { provider } = yield* selection(model)
      // A host that can take it now (reachable, up), as a turn's pick finds one, with room.
      const host = yield* Effect.option(hosts.pick(null, provider))
      if (host._tag === "None") {
        return false
      }
      const account = hosts.account(host.value.id)
      return (yield* hosts.states).some((h) => h.account === account && h.used < 0.9)
    })

  const patience: Patience = { ...PATIENCE, ...config.patience }
  /**
   * `effect` on a fiber of its own, its outcome waited for only so long: none after that, while it
   * goes on. Interrupting the wait never cuts it off halfway.
   */
  const patient = <A, E>(effect: Effect.Effect<A, E>, ms: number) =>
    Effect.gen(function* awaiting() {
      const done = yield* Deferred.make<A, E>()
      yield* fork(
        effect.pipe(
          Effect.onExit((exit) => Deferred.done(done, exit)),
          Effect.ignoreCause,
        ),
      )
      return yield* Effect.timeoutOption(Deferred.await(done), `${ms} millis`)
    })

  const lives = new Map<string, Live>()
  /** Programs starting, by thread: failing one ends its start (`force`). */
  const starts = new Map<string, Deferred.Deferred<never, NoHost>>()
  /** Threads whose process is ended to stop them: nothing that waits for one starts meanwhile. */
  const stops = new Set<string>()
  /** Kicks waiting for their thread's lock: one more would find what it finds. */
  const kicks = new Map<string, Deferred.Deferred<null>>()
  const locks = new Map<string, Semaphore.Semaphore>()
  const timers = new Map<string, Fiber.Fiber<unknown>>()
  const waiters = new Map<string, Deferred.Deferred<Ended>>()
  const once = new Map<ThreadId, SendOptions>()
  /** Waiting work they've been told of this run (each is told once, by its key, across runs too). */
  const told = new Set<number>()
  /** Since when each thread's work has found every host at a limit, until a turn of it starts. */
  const limitedSince = new Map<string, number>()
  /** The machines each thread's work waits for, until they're heard again or a turn of it starts. */
  const awaited = new Map<ThreadId, readonly string[]>()
  /** The core stopping: what it cuts off stays running in the record, for the next run. */
  let closing = false
  const stopping = () => closing || config.stopping?.() === true

  const judged = slowStarts()
  const slow = (ms: number, start: string, kind: StartKind | null) =>
    Effect.suspend(() => {
      const { error, text } = judged(ms, start, kind)
      return error ? Effect.logError(text) : Effect.logWarning(text)
    })
  /** What `thread`'s start holds up; `answers`, whether the user's words wait on it. */
  const startKind = (thread: ThreadId, answers: boolean): StartKind => {
    if (once.has(thread)) {
      return "completion"
    }
    if (!/^(?:space|side):/u.test(thread)) {
      return "task"
    }
    return answers ? "reply" : "wake"
  }
  const lock = (thread: ThreadId) => {
    let s = locks.get(thread)
    if (!s) {
      s = Semaphore.makeUnsafe(1)
      locks.set(thread, s)
    }
    return s
  }
  const read = (thread: ThreadId) => brain.read(threadRead, thread)
  const ingest = (events: readonly Incoming[]) => Effect.orDie(brain.ingest(events))
  const cancelTimer = (thread: ThreadId) =>
    Effect.suspend(() => {
      const t = timers.get(thread)
      timers.delete(thread)
      return t ? Fiber.interrupt(t) : Effect.void
    })

  const close = (live: Live) =>
    Effect.sync(() => {
      if (lives.get(live.thread) === live) {
        lives.delete(live.thread)
      }
      live.runner.proc.end()
      const killers = [
        setTimeout(() => {
          live.runner.proc.kill()
        }, 5000),
        // One that's stuck may not heed the first.
        setTimeout(() => {
          live.runner.proc.kill("SIGKILL")
        }, 10_000),
      ]
      void live.runner.proc.exited.finally(() => {
        for (const killer of killers) {
          clearTimeout(killer)
        }
      })
    })

  /**
   * What's told a program, waited for only while it runs and only so long: one that never answers
   * doesn't hold its thread. What a message says is in its turn's record before it's sent, so a
   * program ended meanwhile (`minding`) hands it on with its turn.
   */
  const deliver = (live: Live, effect: Effect.Effect<void>): Effect.Effect<void> =>
    Effect.gen(function* delivering() {
      if (live.code !== null) {
        yield* gone(live, live.code)
        return
      }
      const exited = Effect.promise(async () => {
        await live.runner.proc.exited
      })
      const taken = yield* patient(Effect.raceFirst(effect, exited), patience.sendMs)
      if (Option.isNone(taken)) {
        yield* Effect.logWarning(
          `${live.thread}: ${providerOf(live.host)} on ${live.host.id} hasn't answered a message for ${secs(patience.sendMs)} s`,
        )
      }
    })

  /**
   * Asks a program silent in the middle of a turn whether it still answers, and ends one that
   * doesn't: its turn is cut, and carries on in a new process (`endWrites`).
   */
  const minding = (live: Live) =>
    Effect.gen(function* asking() {
      const { ping, proc } = live.runner
      if (ping === undefined) {
        return
      }
      const { quietMs, answerMs } = patience
      let missed = 0
      // periodic: a program gone deaf says nothing, and only asking it tells it from one at work.
      while (live.code === null) {
        const quiet = Date.now() - live.heardAt
        if (live.turn === null || live.handling || quiet < quietMs) {
          missed = 0
          yield* Effect.sleep(`${quiet < quietMs ? quietMs - quiet : quietMs} millis`)
          continue
        }
        const asked = Date.now()
        const answer = yield* Effect.timeoutOption(ping, `${answerMs} millis`)
        // Its machine not heard says nothing of the program: its link's end does.
        const away = live.host.machine.reachable?.() === false
        if (Option.isSome(answer) || live.heardAt >= asked || live.handling || away) {
          live.heardAt = Date.now()
          missed = 0
          continue
        }
        missed += 1
        if (missed === 2) {
          yield* Effect.logError(
            `${live.thread}: ${providerOf(live.host)} on ${live.host.id} (pid ${proc.pid}) stopped answering; ended, its turn carries on in a new process`,
          )
          proc.kill("SIGKILL")
          return
        }
      }
    })

  // Accounts: health and usage into the brain when it changes in a way that matters.
  const report = (id: string) =>
    Effect.gen(function* reporting() {
      const state = (yield* hosts.states).find((h) => h.account === hosts.account(id))
      if (state) {
        yield* reportAccount(accountOf(state)).pipe(Effect.provideService(Brain, brain))
      }
    })

  const learn = (id: string, batch: readonly CliMessage[]) =>
    Effect.gen(function* learning() {
      const limits = batch.findLast((m) => m.type === "rate_limit_event")?.rate_limit_info
      if (!limits?.unifiedWindows) {
        return
      }
      const windows: Window[] = Object.entries(limits.unifiedWindows).map(([name, w]) => ({
        name,
        used: w.utilization ?? 0,
        resetsAt: (w.resetsAt ?? 0) * 1000,
      }))
      if (yield* hosts.learn(id, windows)) {
        yield* report(id)
      }
    })

  /** The delegation server, for work that may delegate, and a task's own state (delegate.ts, OWN_STATE). */
  const switchServer = (
    t: Thread,
    machine: Machine,
  ): Record<string, { url: string; token?: string }> => {
    const { delegate, tools } = t.permissions
    return delegate || (t.parent !== null && tools.length > 0)
      ? {
          switch: { url: config.delegateUrl(machine), token: delegation.token(t.thread, delegate) },
        }
      : {}
  }

  const launch: (
    t: Thread,
    host: Host,
    effort: string,
    selected: ReturnType<typeof route>,
    folders: ReadonlyMap<string, string>,
    steps: Steps,
  ) => Effect.Effect<Live, NoHost> = Effect.fnUntraced(function* launching(
    t: Thread,
    host: Host,
    effort: string,
    selected: ReturnType<typeof route>,
    folders: ReadonlyMap<string, string>,
    steps: Steps,
  ) {
    // A folder of its own (a task's), else the project's on this machine, else the default; and
    // the machine's home when it hasn't that.
    const m = timedHost(host, steps).machine
    const wanted = t.cwd === config.cwd ? (folders.get(m.id) ?? t.cwd) : t.cwd
    const { provider, id: model } = selected
    // Codex needs the real path only after initialization. Resolve it with the spawn rather
    // than waiting a whole round trip (two when the requested folder is missing).
    const cwd =
      provider === "codex" && m.resolveOnSpawn === true ? wanted : yield* folderOn(m, wanted)
    const before = t.host === null ? undefined : hosts.get(t.host)
    // A session moves within a provider; the adapter starts a new one where this login can't
    // see it, from the record.
    const same = before !== undefined && providerOf(before) === provider
    const stable = config.stable ? (yield* timed(steps, "stable", config.stable(t))).trim() : ""
    const mcp = switchServer(t, host.machine)
    const look = t.permissions.apps === "look"
    if (config.appsUrl !== undefined && (t.permissions.tools.length > 0 || look)) {
      // The thread rides along, so a call that speaks for the user is held in its space.
      const apps = new URL(yield* timed(steps, "apps", config.appsUrl(host.machine)))
      apps.searchParams.set("thread", t.thread)
      if (look) {
        apps.searchParams.set("look", "1")
      }
      if (once.has(t.thread)) {
        for (const app of config.worksOnly ?? []) {
          apps.searchParams.append("without", app)
        }
      }
      mcp.apps = { url: apps.toString() }
    }
    const halt = yield* Deferred.make<never, NoHost>()
    starts.set(t.thread, halt)
    const late = Effect.andThen(
      Effect.sleep(`${patience.startMs} millis`),
      Effect.andThen(
        Effect.logError(
          `${t.thread}: ${provider} on ${host.id} didn't start in ${secs(patience.startMs)} s; ended, its work waits for another try`,
        ),
        Effect.fail(new NoHost({ limited: false, resetAt: null, unreachable: [] })),
      ),
    )
    return yield* Effect.acquireUseRelease(
      timed(
        steps,
        "adapter",
        adapters[provider].start({
          host: timedHost(workOn(host, t.thread), steps),
          startupStep: (name, ms) => {
            steps.set(name, ms)
          },
          cwd,
          session: same ? t.session : null,
          history: () =>
            timed(steps, "history", brain.read(historyRead, t.thread, full, keepTokens)),
          model,
          effort,
          system: [(yield* timed(steps, "system", config.system)).trim(), SYSTEM, stable]
            .filter((s) => s !== "")
            .join("\n\n"),
          permissions: t.permissions,
          mcp,
          ...(provider !== "claude" ||
          config.settings === undefined ||
          t.permissions.tools.length === 0
            ? {}
            : { settings: yield* timed(steps, "hooks", config.settings(host.machine)) }),
          suggest: suggests(t.thread, once.has(t.thread)),
        }),
      ).pipe(
        // Never answering, or stopped before it did: the adapter ends the process as it's let go.
        Effect.raceFirst(Effect.raceFirst(Deferred.await(halt), late)),
        Effect.ensuring(
          Effect.sync(() => {
            starts.delete(t.thread)
          }),
        ),
        Effect.interruptible,
      ),
      (runner) =>
        Effect.gen(function* registering() {
          // A link lost during startup never took the queued work. Leave it for the next drain,
          // which finds whether another machine takes it.
          if (host.machine.reachable?.() === false) {
            return yield* Effect.fail(
              new NoHost({ limited: false, resetAt: null, unreachable: [] }),
            )
          }
          const { session } = runner
          if (session !== t.session) {
            yield* ingest([
              event(`session:${session}`, ThreadSession.type, {
                thread: t.thread,
                host: host.id,
                session,
              }),
            ])
          }
          const live: Live = {
            thread: t.thread,
            once: once.has(t.thread),
            host,
            session,
            runner,
            turn: null,
            stderr: "",
            heard: false,
            heardAt: Date.now(),
            handling: false,
            code: null,
            effort,
            model,
            resolved: null,
          }
          lives.set(t.thread, live)
          void new Response(runner.proc.stderr).text().then((s) => {
            live.stderr = s.slice(-2000)
            return s
          })
          yield* fork(reader(live))
          return live
        }),
      (runner, exit) =>
        exit._tag === "Failure"
          ? Effect.sync(() => {
              runner.proc.kill("SIGKILL")
            })
          : Effect.void,
    )
  })

  // After a turn's end is in the brain.
  const finish: (live: Live, t: Running, end: Ended) => Effect.Effect<void> = Effect.fnUntraced(
    function* finishing(live: Live, t: Running, end: Ended) {
      yield* hosts.end(live.host.id)
      yield* report(live.host.id)
      const waiter = waiters.get(t.id)
      waiters.delete(t.id)
      if (waiter) {
        yield* Deferred.succeed(waiter, end)
      }
      if (end.status === "limited") {
        // It carries on on another account, or waits for one (its end recorded that); owed the
        // user a reply it never gave, they hear that it waits when none can take it.
        yield* close(live)
        yield* limit(live.host.id, end.resetAt ?? Date.now() + 15 * MINUTE)
      } else if (end.status === "failed" && SIGNED_OUT.test(end.result)) {
        // The login can't run turns until the user signs it in; others take its threads meanwhile,
        // this one's included (its end recorded its carry-on). Unless Claude Code finds it there
        // again at once: one process on the Mac mini's own login said "Not logged in" between
        // turns that ran on it, its token hours from lapsing and never rewritten, and the login
        // read as signed out in Health and Settings for nothing (3 December 2026).
        yield* close(live)
        yield* holdSignedOut(live, end.result)
      } else if (end.result === NOT_STARTED) {
        // It carries on on another host (its end recorded that); this one waits until it starts.
        yield* close(live)
        yield* holdUntil(live.host.id, CANT_START, startsThere)
      } else if (end.result === REFRESHED) {
        // Its process holds the revoked token: its carry-on starts one on the login as it is now.
        yield* close(live)
      } else if (end.status === "failed" && BROKEN_SESSION.test(end.result) && !live.once) {
        // The next turn starts one from the record.
        yield* fork(compact(t.thread.thread))
      } else if (live.once) {
        yield* close(live)
      } else if (end.context >= compactTokens) {
        yield* fork(compactIfSmaller(t.thread.thread, end.context))
      } else {
        yield* arm(t.thread.thread, Date.now(), end.context)
      }
      once.delete(t.thread.thread)
      const { parent } = t.thread
      if (parent !== null && end.status !== "interrupted") {
        yield* fork(kickSoon(parent))
      }
    },
  )

  /**
   * What a turn's end is written with, in its one write: a task's end and the wake it owes its
   * parent, and the carry-on of a turn cut off partway. A restart between them can't lose either.
   */
  const endWrites = (live: Live, t: Running, end: Ended) => {
    const { parent } = t.thread
    // A cancelled task's parent already knows.
    const toParent = parent !== null && end.status !== "interrupted"
    const task = toParent ? t.thread.thread : null
    const reading = brain.read(endRead, task, live.once ? null : live.thread, t.id, end)
    return reading.pipe(
      Effect.map(({ ended, carry }): Incoming[] => {
        const out: Incoming[] = []
        if (parent !== null && task !== null) {
          out.push(
            event(`${t.id}:task`, TaskEnded.type, {
              task,
              parent,
              title: t.thread.title,
              status: ended === "blocked" ? ended : end.status,
              result: end.result,
              costUsd: end.costUsd,
              ...(t.tagged !== null && { model: tagOf(live, t.tagged) }),
            } satisfies typeof TaskEnded.payload.Type),
          )
          // Its progress, while its work carries on by itself, stays on its row: the parent wakes
          // for its end.
          if (ended !== null) {
            out.push(
              waitingEvent(`${t.id}:task:wake`, {
                thread: parent,
                text: "",
                note: endNote(task, t.thread.title, ended, end.result),
                from: "steer",
              }),
            )
          }
        }
        if (carry !== null) {
          const { cut, why } = carry
          // One that hit its limit after it replied owes the user nothing more.
          const as =
            end.status === "limited" && t.replies.length > 0
              ? { ...cut, from: "steer" as const }
              : cut
          out.push(carryEvent(live.thread, t.id, as, why))
        }
        return out
      }),
    )
  }

  // Claude Code's output, coalesced over 50 ms into one ingest per batch.
  const begin = Effect.fnUntraced(function* beginning(
    live: Live,
    turn: Running,
    text: string,
    delta: string,
    wake: string,
    sensed?: boolean,
    owes?: string,
    /** The waiting work it takes in (`thread.waiting` seqs). */
    took: readonly number[] = [],
  ) {
    live.turn = turn
    turn.checkReply = !live.once
    turn.account = hosts.account(live.host.id)
    waiters.set(turn.id, yield* Deferred.make<Ended>())
    yield* ingest([
      event(`${turn.id}:start`, TurnStarted.type, {
        thread: live.thread,
        turn: turn.id,
        host: live.host.id,
        account: turn.account,
        session: live.session,
        // A completion's prompt isn't kept: its instructions are code and its input the brain's
        // own records, by the thousands a day (2 GB of an 8 GB brain, Dec 10).
        text: live.once ? "" : text,
        delta: live.once ? "" : delta,
        ...(wake !== "" && { wake }),
        model: live.model,
        effort: live.effort,
        ...(sensed === true && { sensed: true }),
        ...(owes !== undefined && owes !== "" && { owes }),
        took,
      }),
      ...retag(live, turn),
    ])
    yield* hosts.begin(live.host.id)
    yield* report(live.host.id)
    return turn
  })

  // Claude Code starts a turn of its own when background work it ran finishes.
  const adopt = Effect.fnUntraced(function* adopting(live: Live) {
    const row = yield* read(live.thread)
    if (live.turn || !row) {
      return live.turn
    }
    return yield* begin(live, newTurn(row), "", "", "")
  })

  // One line back into a turn about to end, as a step of its own: not the user's words, so what
  // it answers stays in the turn.
  const remind = Effect.fnUntraced(function* reminding(live: Live, t: Running, text: string) {
    const uuid = crypto.randomUUID()
    t.pending.set(uuid, "queued")
    // A line back into a step the senses woke is that step's too.
    if (t.woken) {
      t.sensed.add(uuid)
    }
    yield* ingest([
      event(`${t.id}:${uuid}`, TurnInjected.type, {
        thread: live.thread,
        turn: t.id,
        kind: "wake",
        text,
        ...(t.woken && { sensed: true }),
      }),
    ])
    yield* deliver(live, live.runner.send(text, uuid, "next"))
  })

  // A task's report is read before it reaches the user (autonomy's report check): what needs
  // their hands is an ask, not a report (Switchboard's sb/mcp.rs:2567). It goes back until it
  // passes or its last line bypasses the check (turn.ts `reportBypass`).
  const readReport = (live: Live, t: Running, end: Ended) => {
    if (
      config.report === undefined ||
      live.once ||
      t.thread.parent === null ||
      end.status !== "done" ||
      end.result.trim() === ""
    ) {
      return Effect.succeed(null)
    }
    const readOf = config.report
    // Progress no one is woken for isn't read.
    return Effect.flatMap(brain.read(taskEndRead, t.thread.thread, end.status, t.id), (ended) =>
      ended === null
        ? Effect.succeed(null)
        : readOf({
            thread: t.thread.thread,
            turn: t.id,
            title: t.thread.title,
            text: end.result,
            ...(t.bypass !== null && { bypass: t.bypass }),
          }),
    )
  }

  // Claude Code's prompt suggestion comes once a turn has ended: it goes with the thread's last
  // turn while that ended done and no other has started.
  const suggest = Effect.fnUntraced(function* suggesting(live: Live, batch: readonly CliMessage[]) {
    const text = (batch.findLast((m) => m.type === "prompt_suggestion")?.suggestion ?? "").trim()
    if (text === "" || live.turn) {
      return
    }
    const row = yield* read(live.thread)
    if (row?.turn && row.status === "done") {
      yield* ingest([
        event(`${row.turn}:suggested`, TurnSuggested.type, {
          thread: live.thread,
          turn: row.turn,
          text,
        }),
      ])
    }
  })

  const handle = Effect.fnUntraced(function* handling(live: Live, batch: readonly CliMessage[]) {
    yield* output(live, batch)
    yield* suggest(live, batch)
  })

  const output = Effect.fnUntraced(function* outputting(live: Live, batch: readonly CliMessage[]) {
    live.heard = true
    yield* learn(live.host.id, batch)
    const own = batch.some((m) => m.type === "assistant" || m.type === "stream_event")
    const t = live.turn ?? (own ? yield* adopt(live) : null)
    if (!t) {
      return
    }
    const begun = begins(live, t, batch)
    const absorbed = absorb(t, batch)
    const { nudge } = absorbed
    const end = absorbed.end === null ? null : yield* refreshedEnd(live, absorbed.end)
    // Its model first, so what the batch's calls write is tagged with it.
    const drafts = [...begun, ...retag(live, t), ...absorbed.drafts]
    const back = end === null ? null : yield* readReport(live, t, end)
    if (back !== null) {
      // Not its end yet: the task hears why, and its next end is read again.
      t.closing = null
      yield* ingest(drafts.filter((d) => d.type !== TurnEnded.type))
      yield* remind(live, t, back)
      return
    }
    if (end) {
      // Free the process for the next message before the write lands.
      live.turn = null
    }
    // Done while its work goes on (a watch of its own, a script it set) or is blocked, its end says
    // so: it waits.
    const going = end?.status === "done" && (yield* brain.read(unfinishedRead, live.thread))
    const written =
      going || end?.result === REFRESHED
        ? drafts.map((d) =>
            d.type === TurnEnded.type ? { ...d, payload: going ? { ...end, going } : end } : d,
          )
        : drafts
    yield* Effect.gen(function* writing() {
      yield* ingest(end ? [...written, ...(yield* endWrites(live, t, end))] : written)
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          // Its end isn't in the record: it's cut off with its process instead (`reader`).
          live.turn ??= t
        }),
      ),
    )
    if (nudge !== null) {
      yield* remind(live, t, nudge)
    }
    if (end) {
      yield* finish(live, t, end)
    }
  })

  /**
   * The turn under way on a process that's gone, ended as that says. A process may go between its
   * start and its turn's beginning, after its reader looked: whoever sees it (the reader, or the
   * start) ends the turn, once.
   */
  const gone = (live: Live, code: number): Effect.Effect<void> =>
    Effect.gen(function* ending() {
      const t = live.turn
      if (!t) {
        return
      }
      live.turn = null
      if (stopping() && !t.interrupted) {
        return
      }
      // A one-off's too: a stray `pkill` on its machine SIGTERMed a triage completion (Dec 11), which
      // its caller runs again once (againIfCut) as a cut, not a failure of its own.
      const signalled = !t.interrupted && SIGNALLED.has(code)
      const cut = signalled && (yield* brain.read(cutsInARowRead, live.thread)) < MAX_CUTS
      let end = endOf(
        t,
        "failed",
        live.stderr.trim() === ""
          ? `${providerOf(live.host)} exited with ${code}`
          : live.stderr.trim(),
      )
      if (t.interrupted) {
        end = endOf(t, "interrupted", t.cutBy ?? STOPPED)
      } else if (cut) {
        end = endOf(t, "interrupted", CUT_OFF)
      } else if (!live.heard && code !== 0 && (yield* startsThere(live.host)) === false) {
        // Not a word, and the program doesn't start there now: the machine is what failed.
        yield* Effect.logWarning(`${live.host.id}: the agent can't start: ${end.result}`)
        end = endOf(t, "interrupted", NOT_STARTED)
      } else {
        end = yield* refreshedEnd(live, end)
      }
      // Cut, it carries on (`endWrites`) once the core serves again.
      yield* ingest([
        event(`${t.id}:end`, TurnEnded.type, end),
        ...(yield* endWrites(live, t, end)),
      ])
      yield* finish(live, t, end)
    })

  const reader = (live: Live): Effect.Effect<void> =>
    Effect.gen(function* reading() {
      const minder = yield* fork(minding(live))
      yield* live.runner.messages.pipe(
        Stream.groupedWithin(256, "50 millis"),
        Stream.runForEach((batch) =>
          Effect.suspend(() => {
            live.handling = true
            return Effect.ensuring(
              handle(live, batch),
              Effect.sync(() => {
                live.handling = false
                live.heardAt = Date.now()
              }),
            )
          }),
        ),
        // What it said couldn't be taken in (a write refused, say). It would run on with no one
        // hearing it, its turn never over: Dec 13, a refused event left eight tasks so.
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logError(
              `${live.thread}: what ${providerOf(live.host)} on ${live.host.id} said couldn't be taken in; ended, its turn carries on in a new process`,
              cause,
            ),
            Effect.sync(() => {
              live.runner.proc.kill("SIGKILL")
            }),
          ),
        ),
      )
      const exited = Effect.promise(async () => await live.runner.proc.exited)
      const soon = yield* Effect.timeoutOption(exited, `${patience.exitMs} millis`)
      if (Option.isNone(soon)) {
        // Its output is over and it runs on: nothing it does can be heard any more.
        yield* Effect.logWarning(
          `${live.thread}: ${providerOf(live.host)} on ${live.host.id} closed its output and ran on; ended`,
        )
        live.runner.proc.kill("SIGKILL")
      }
      const code = Option.isSome(soon) ? soon.value : yield* exited
      live.code = code
      if (lives.get(live.thread) === live) {
        lives.delete(live.thread)
      }
      yield* Fiber.interrupt(minder)
      yield* gone(live, code)
    })

  // Closes the process once the thread goes quiet, and rebuilds a big session just before
  // its prompt cache expires: the next message would write all of it again anyway.
  const arm = (thread: ThreadId, endedAt: number, context: number) =>
    Effect.gen(function* arming() {
      yield* cancelTimer(thread)
      const timer = yield* fork(
        Effect.gen(function* waiting() {
          yield* Effect.sleep(Math.max(0, endedAt + liveMs - Date.now()))
          yield* lock(thread).withPermit(
            Effect.suspend(() => {
              const live = lives.get(thread)
              return live && !live.turn ? close(live) : Effect.void
            }),
          )
          if (context >= compactIdleTokens) {
            yield* Effect.sleep(Math.max(0, endedAt + ttl - 2 * MINUTE - Date.now()))
            yield* compact(thread)
          }
        }),
      )
      timers.set(thread, timer)
    })

  const compact = (thread: ThreadId): Effect.Effect<void> =>
    lock(thread).withPermit(
      Effect.gen(function* compacting() {
        const t = yield* read(thread)
        const live = lives.get(thread)
        if (!t || live?.turn) {
          return
        }
        if (live) {
          yield* close(live)
        }
        // No session: the next launch starts one from the record.
        if (t.host !== null) {
          yield* ingest([
            event(`session:compact:${crypto.randomUUID()}`, ThreadSession.type, {
              thread,
              host: t.host,
              session: "",
            }),
          ])
        }
      }),
    )

  // Right after a turn its cache is warm: a session that would come back about as big stays, and
  // is rebuilt only if it's left idle until its cache expires (`arm`).
  const compactIfSmaller = (thread: ThreadId, context: number) =>
    Effect.gen(function* weighing() {
      const endedAt = Date.now()
      const chars = yield* brain.read(rebuiltRead, thread, full, keepTokens)
      yield* paysToRebuild(chars, context) ? compact(thread) : arm(thread, endedAt, context)
    })

  const inject = Effect.fnUntraced(function* injecting(
    live: Live,
    t: Running,
    kind: "steer" | "wake",
    text: string,
    note: string,
    owed: boolean,
    sensed: boolean,
    images: readonly Image[] = [],
    /** The waiting work it carries in, and the words it owes from it. */
    took: readonly number[] = [],
    owes?: string,
  ) {
    const uuid = crypto.randomUUID()
    t.pending.set(uuid, "queued")
    if (owed) {
      owe(t, uuid)
    }
    if (sensed) {
      t.sensed.add(uuid)
    }
    const said = kind === "wake" ? deltaBlock(text) : text
    // A steer's note goes to the agent; the record keeps the user's words.
    const refresh =
      kind === "steer" && config.delta
        ? yield* config.delta(t.thread, text, { steering: true })
        : ""
    const context = [refresh, note].filter(Boolean).join("\n")
    const body = context === "" ? said : `${deltaBlock(context)}\n\n${said}`
    yield* ingest([
      event(`${t.id}:${uuid}`, TurnInjected.type, {
        thread: live.thread,
        turn: t.id,
        kind,
        text: said,
        ...(sensed && { sensed: true }),
        ...(owes !== undefined && owes !== "" && { owes }),
        ...(kind === "steer" && note !== "" && { wake: note }),
        ...(took.length > 0 && { took }),
      }),
    ])
    yield* deliver(
      live,
      live.runner.send(body, uuid, kind === "steer" ? steerPriority(t) : "next", images),
    )
    return t.id
  })

  // What waits joins the running turn: their words as a steer, else a wake.
  const injectWaiting = (
    live: Live,
    t: Running,
    queued: readonly { readonly seq: number; readonly w: Waiting }[],
  ) => {
    const m = merged(
      queued.map((r) => r.w),
      { thread: live.thread, text: "", note: "", from: "steer" },
    )
    const took = queued.map((r) => r.seq)
    return m.text === ""
      ? inject(
          live,
          t,
          "wake",
          m.wakeText,
          "",
          m.from === "owed",
          m.from === "sensed",
          [],
          took,
          m.owes,
        )
      : inject(live, t, "steer", m.text, m.wakeText, true, false, m.images, took, m.owes)
  }

  // The machines work waits for, as last said (config.unreachable); null before anything is, so the
  // first drain clears what a run before left open. It goes by what waits, not by what's placed: Dec
  // 30 each completion the core's server took said the quiet Macs were back, and the next look at the
  // work still waiting for them raised it anew, 12 times in 7 minutes, each with a wake of its own.
  let quiet: string | null = null
  const sayAwaited = Effect.suspend(() => {
    const machines = [...new Set([...awaited.values()].flat())].toSorted()
    const key = machines.join(" ")
    const tell = config.unreachable
    if (key === quiet || tell === undefined) {
      return Effect.void
    }
    quiet = key
    return tell(machines)
  })
  const heard = (machine: string) =>
    hosts.all.some((h) => h.machine.id === machine && h.machine.reachable?.() !== false)
  /** What `thread`'s work waits for now: nothing once a turn of it starts. */
  const awaits = (thread: ThreadId, machines: readonly string[]) =>
    Effect.suspend(() => {
      if (machines.length > 0) {
        awaited.set(thread, machines)
      } else if (!awaited.delete(thread)) {
        return Effect.void
      }
      return sayAwaited
    })

  // Under the thread's lock.
  const ready = Effect.fnUntraced(function* readying(
    t: Thread,
    effort: string | undefined,
    steps: Steps = new Map(),
  ) {
    if (stopping()) {
      return yield* Effect.fail(new NoHost({ limited: false, resetAt: null, unreachable: [] }))
    }
    const live = lives.get(t.thread)
    // A thread stays on its host while its session is live or its prompt cache warm.
    const warmCache = live !== undefined || Date.now() - t.endedAt < ttl
    const folders = config.folders
      ? yield* timed(steps, "folders", config.folders(t))
      : new Map<string, string>()
    const routed = yield* timed(steps, "model", selection(t.model))
    const completion = once.get(t.thread)
    const pinned = completion?.account
    const pickFor = (s: ReturnType<typeof route>) =>
      hosts.pick(
        warmCache ? t.host : null,
        s.provider,
        new Set(folders.keys()),
        pinned ?? s.account,
        completion?.eligibleAccounts?.(s.provider, s.id),
        completion?.onServer === true,
      )
    // Every account of its subscription at its limit: it moves to the overflow's, tier for tier,
    // rather than wait. Its next turn goes back once one has room.
    const overflowing = (e: NoHost) =>
      Effect.gen(function* moving() {
        const to = e.limited && pinned === undefined ? yield* overflowTo : null
        const next = to === null ? null : overflowRoute(routed, to)
        if (next === null) {
          return yield* Effect.fail(e)
        }
        // Neither can take it: it waits for whichever comes back first.
        const h = yield* Effect.mapError(
          pickFor(next),
          (o) =>
            new NoHost({
              limited: true,
              resetAt:
                o.limited && o.resetAt !== null && (e.resetAt === null || o.resetAt < e.resetAt)
                  ? o.resetAt
                  : e.resetAt,
              unreachable: [...new Set([...e.unreachable, ...o.unreachable])].toSorted(),
            }),
        )
        yield* Effect.logInfo(
          `${t.thread}: every ${routed.provider} account at its limit, on ${h.id} as ${next.id}`,
        )
        return { host: h, selected: next }
      })
    const { host, selected } = yield* timed(
      steps,
      "pick",
      pickFor(routed).pipe(
        Effect.map((h) => ({ host: h, selected: routed })),
        Effect.catchTag("NoHost", overflowing),
      ),
    )
    // A session started on a token that lapses soon, or that its login has replaced since (a
    // refresh revokes it), starts again on a fresh one, in the same session.
    if (
      live &&
      live.host.id === host.id &&
      live.model === selected.id &&
      (live.runner.until ?? Number.POSITIVE_INFINITY) - Date.now() > FRESH_MS &&
      !(yield* timed(steps, "fresh", superseded(live)))
    ) {
      return live
    }
    if (live) {
      yield* timed(steps, "close", close(live))
    }
    return yield* timed(
      steps,
      "launch",
      launch(
        t,
        host,
        effort ??
          t.permissions.effort ??
          (selected.provider === "codex" ? completion?.codexEffort : undefined) ??
          (yield* timed(steps, "effort", defaultEffort)),
        selected,
        folders,
        steps,
      ),
    )
  })

  // Work no host can take waits in the record, and the first turn that starts takes it all in. The
  // user hears it waits on a limit when it's their words, or a reply to them cut off partway: once
  // for each, and only when every host is at a limit. With none linked in (the core just restarted,
  // the machines not back yet) it waits quietly: a host soon takes it.
  const wait = (thread: ThreadId, w: Waiting, e: NoHost) =>
    Effect.gen(function* waiting() {
      if (once.has(thread)) {
        return
      }
      if (hasWork(w)) {
        yield* ingest([event(`waiting:${thread}:${crypto.randomUUID()}`, ThreadWaiting.type, w)])
      }
      // One it waited for is waited for until it's heard again: `pick` names a machine only until
      // its link is dropped.
      const still = (awaited.get(thread) ?? []).filter((m) => !heard(m))
      yield* awaits(thread, [...new Set([...still, ...e.unreachable])])
      const tell = config.waiting
      if (!e.limited) {
        limitedSince.delete(thread)
        return
      }
      const now = Date.now()
      const since = limitedSince.get(thread) ?? now
      limitedSince.set(thread, since)
      if (tell === undefined || now - since < LIMIT_GRACE) {
        return
      }
      for (const { seq, w: x } of yield* brain.read(waitingRowsRead, thread)) {
        if (!told.has(seq) && (x.text.trim() !== "" || partwayOf(x))) {
          told.add(seq)
          yield* tell(thread, e.resetAt, partwayOf(x), `waiting:${String(seq)}`)
        }
      }
    })

  const start: (
    thread: ThreadId,
    text: string,
    wakeText: string,
    effort?: string,
    images?: readonly Image[],
    from?: "owed" | "sensed" | "steer",
  ) => Effect.Effect<TurnId, NoHost> = Effect.fnUntraced(function* starting(
    thread: ThreadId,
    given: string,
    givenWake: string,
    givenEffort?: string,
    givenImages: readonly Image[] = [],
    givenFrom: "owed" | "sensed" | "steer" = "steer",
  ) {
    const t0 = performance.now()
    const steps: Steps = new Map()
    const t = yield* timed(steps, "thread", read(thread))
    if (!t) {
      return yield* Effect.die(new Error(`No thread ${thread}`))
    }
    const own: Waiting = {
      thread,
      text: given,
      note: givenWake,
      from: givenFrom,
      ...(givenEffort === undefined ? {} : { effort: givenEffort }),
      ...(givenImages.length === 0 ? {} : { images: givenImages }),
    }
    // What waited for a host goes first, in the order it came.
    const rows = once.has(thread)
      ? []
      : yield* timed(steps, "waiting", brain.read(waitingRowsRead, thread))
    const m = merged(
      rows.map((r) => r.w),
      own,
    )
    const { text, wakeText, images, from, owes } = m
    // A task's own effort holds for each turn of it, whatever the turn was given.
    const effort = t.permissions.effort ?? m.effort
    yield* timed(steps, "timer", cancelTimer(thread))
    const live = yield* Effect.catchTag(ready(t, effort, steps), "NoHost", (e) =>
      Effect.andThen(wait(thread, own, e), Effect.fail(e)),
    )
    limitedSince.delete(thread)
    yield* awaits(thread, [])
    if (effort !== undefined && effort !== live.effort) {
      live.effort = effort
      yield* timed(steps, "effort", deliver(live, live.runner.effort(effort)))
    }
    const note = config.delta
      ? yield* timed(
          steps,
          "delta",
          config.delta(t, text, {
            step: (name, ms) => {
              steps.set(name, ms)
            },
          }),
        )
      : ""
    const delta = [note.trim(), wakeText.trim()].filter((s) => s !== "").join("\n")
    const since = t.endedAt > 0 ? ` since="${new Date(t.endedAt).toISOString()}"` : ""
    const block = delta === "" ? "" : `<brain-delta${since}>\n${delta}\n</brain-delta>`
    // A turn the senses start is recorded as theirs, as Switchboard's ran in the kernel's own work.
    const turn = yield* timed(
      steps,
      "begin",
      begin(
        live,
        newTurn(t),
        text,
        block,
        wakeText.trim(),
        text.trim() === "" && from === "sensed",
        owes,
        rows.map((r) => r.seq),
      ),
    )
    const ms = performance.now() - t0
    if (ms >= SLOW_START_MS) {
      const kind = startKind(thread, text.trim() !== "" || from === "owed")
      yield* slow(
        ms,
        `slow start (${kind}): ${thread} on ${live.host.id} in ${(ms / 1000).toFixed(1)} s: ${stepsText(steps, ms)}`,
        kind,
      )
    }
    const uuid = crypto.randomUUID()
    turn.pending.set(uuid, "queued")
    // A turn a wake starts owes the user nothing, unless it picks up a reply owed to them.
    if (text.trim() !== "" || from === "owed") {
      owe(turn, uuid)
    }
    if (text.trim() === "" && from === "sensed") {
      turn.sensed.add(uuid)
    }
    yield* deliver(
      live,
      live.runner.send([block, text].filter((s) => s !== "").join("\n\n"), uuid, undefined, images),
    )
    return turn.id
  })

  const open = (thread: ThreadId, options: SendOptions) =>
    Effect.gen(function* opening() {
      if (yield* read(thread)) {
        return
      }
      yield* brain.dispatch({
        id: `open:${thread}`,
        type: OpenThread.type,
        source: "agent",
        payload: {
          thread,
          parent: null,
          title: options.title ?? thread,
          cwd: options.cwd ?? config.cwd,
          model: options.model ?? config.model ?? "heavy",
          permissions: options.permissions ?? config.permissions ?? DEFAULT_PERMISSIONS,
        },
      })
    })

  // Starts what waits for the thread, or joins it to the running turn. Null when nothing waits (or
  // the thread isn't open yet: what waits starts with its first turn).
  const kick = (
    thread: ThreadId,
    /** Called as its turn at the lock comes. */
    begun?: () => void,
  ): Effect.Effect<TurnId | null, NoHost> =>
    Effect.suspend(() => {
      const asked = performance.now()
      return lock(thread).withPermit(
        Effect.gen(function* kicking() {
          begun?.()
          // Being stopped: what waits for it goes with it.
          if (stops.has(thread)) {
            return null
          }
          const held = performance.now() - asked
          if (held >= SLOW_START_MS) {
            yield* slow(
              held,
              `slow start: ${thread} waited ${(held / 1000).toFixed(1)} s for its lock`,
              null,
            )
          }
          const t = yield* read(thread)
          const queued = yield* brain.read(waitingRowsRead, thread)
          if (once.has(thread) || t === null || queued.length === 0) {
            return null
          }
          const live = lives.get(thread)
          return live?.turn
            ? yield* injectWaiting(live, live.turn, queued)
            : yield* start(thread, "", "")
        }),
      )
    })

  // A kick for whoever only means it to start: one waits for a thread's lock at a time, and none
  // is waited for past `kickMs`. What a kick doesn't take waits in the record for the next.
  const kickSoon = (thread: ThreadId): Effect.Effect<void> =>
    Effect.gen(function* kickingSoon() {
      const before = kicks.get(thread)
      if (before !== undefined) {
        yield* Effect.timeoutOption(Deferred.await(before), `${patience.kickMs} millis`)
        return
      }
      const done = Deferred.makeUnsafe<null>()
      kicks.set(thread, done)
      const begun = () => {
        if (kicks.get(thread) === done) {
          kicks.delete(thread)
        }
      }
      yield* patient(
        kick(thread, begun).pipe(
          Effect.ignore,
          Effect.ensuring(
            Effect.suspend(() => {
              begun()
              return Deferred.succeed(done, null)
            }),
          ),
        ),
        patience.kickMs,
      )
    })

  // A send with an id: recorded, then started or joined to the running turn.
  const sendRecorded = (thread: ThreadId, id: string, text: string, options: SendOptions) =>
    Effect.gen(function* recorded() {
      yield* ingest([
        waitingEvent(id, {
          thread,
          text,
          note: options.note ?? "",
          from: options.sensed === true ? "sensed" : "steer",
          ...(options.effort !== undefined && { effort: options.effort }),
          ...(options.images !== undefined &&
            options.images.length > 0 && { images: options.images }),
        }),
      ])
      const turn = (yield* kick(thread)) ?? (yield* read(thread))?.turn ?? null
      return turn ?? (yield* Effect.die(new Error(`No turn for ${id}`)))
    })

  const send = (
    thread: ThreadId,
    text: string,
    options: SendOptions = {},
  ): Effect.Effect<TurnId, NoHost | Rejected> =>
    options.id !== undefined && options.once !== true
      ? Effect.andThen(open(thread, options), sendRecorded(thread, options.id, text, options))
      : Effect.andThen(
          open(thread, options),
          lock(thread).withPermit(
            Effect.suspend(() => {
              if (options.once === true) {
                once.set(thread, options)
              }
              const live = lives.get(thread)
              // A steer waits for a tool call under way to return (`steerPriority`).
              return live?.turn
                ? inject(
                    live,
                    live.turn,
                    "steer",
                    text,
                    options.note ?? "",
                    true,
                    false,
                    options.images,
                  )
                : start(
                    thread,
                    text,
                    options.note ?? "",
                    options.effort,
                    options.images,
                    options.sensed === true ? "sensed" : undefined,
                  )
            }),
          ),
        ).pipe(
          Effect.onExit((exit) =>
            exit._tag === "Failure"
              ? Effect.sync(() => {
                  once.delete(thread)
                })
              : Effect.void,
          ),
        )

  const warm = (thread: ThreadId, options: SendOptions = {}) =>
    Effect.andThen(
      Effect.andThen(
        open(thread, options),
        Effect.suspend(() =>
          options.ahead !== undefined && config.ahead && !lives.get(thread)?.turn
            ? config.ahead(thread, options.ahead)
            : Effect.void,
        ),
      ),
      lock(thread).withPermit(
        Effect.gen(function* warming() {
          const t0 = performance.now()
          const steps: Steps = new Map()
          const t = yield* timed(steps, "thread", read(thread))
          if (t && !lives.has(thread)) {
            yield* cancelTimer(thread)
            const live = yield* ready(t, options.effort, steps)
            // A warm holds the thread's lock as a start does, so a turn asked meanwhile waits on
            // it (Dec 10 11:51: space:travel-2 waited 13.5 s, and no start said why). Said like a
            // start, never counted as one.
            const ms = performance.now() - t0
            if (ms >= SLOW_START_MS) {
              yield* slow(
                ms,
                `slow warm: ${thread} on ${live.host.id} in ${(ms / 1000).toFixed(1)} s: ${stepsText(steps, ms)}`,
                null,
              )
            }
            // Idle until a message comes; closed like any other once the thread goes quiet.
            yield* arm(thread, Date.now(), t.context)
            return live
          }
          return null
        }),
      ),
    )

  // `owed`: it bears on the user's words (a fix to them, or a cut reply picked up), so what its
  // step ends on is theirs. Any other wake's text stays in the turn.
  // Recorded first, so a restart can't lose it.
  const wake = (
    thread: ThreadId,
    text: string,
    from: "owed" | "sensed" | "steer" = "steer",
    id = `wake:${thread}:${crypto.randomUUID()}`,
  ): Effect.Effect<void, NoHost | Rejected> =>
    Effect.andThen(
      ingest([waitingEvent(id, { thread, text: "", note: text, from })]),
      Effect.asVoid(patient(kick(thread), patience.kickMs)),
    )

  // `cutBy`: it's cut off from outside, and its end records that, not the user's Stop.
  const interrupt = (thread: ThreadId, cutBy: string | null = null) =>
    Effect.gen(function* interrupting() {
      const live = lives.get(thread)
      const t = live?.turn
      if (!live) {
        return
      }
      if (t) {
        t.cutBy = cutBy
      }
      if (live.once) {
        if (t) {
          t.interrupted = true
        }
        yield* close(live)
        live.runner.proc.kill("SIGKILL")
        return
      }
      if (!t) {
        return
      }
      t.interrupted = true
      yield* fork(live.runner.interrupt)
      const waiter = waiters.get(t.id)
      const ended = waiter
        ? yield* Effect.timeoutOption(Deferred.await(waiter), "10 seconds")
        : Option.none()
      if (Option.isNone(ended)) {
        // It didn't answer: the reader ends the turn once the process is gone.
        live.runner.proc.kill("SIGKILL")
      }
    })

  // What holds a thread's lock may wait on a program that never answers: its process, or its start,
  // ends under it, which lets go of the lock.
  const force = (thread: ThreadId) =>
    Effect.gen(function* forcing() {
      const starting = starts.get(thread)
      if (starting !== undefined) {
        yield* Deferred.fail(
          starting,
          new NoHost({ limited: false, resetAt: null, unreachable: [] }),
        )
      }
      const live = lives.get(thread)
      if (live !== undefined) {
        if (live.turn) {
          live.turn.interrupted = true
        }
        live.runner.proc.kill("SIGKILL")
      }
    })

  // The user's Stop: its turn, else what would carry it on. Under its lock, as `kick` starts what
  // waits under it, so a carry-on either started first (and is interrupted) or never starts.
  const stop = (thread: ThreadId) => {
    const halt = ingest([
      event(`halted:${thread}:${crypto.randomUUID()}`, ThreadHalted.type, { thread }),
    ])
    const halting = lock(thread).withPermit(
      Effect.gen(function* haltingThread() {
        if (lives.get(thread)?.turn) {
          return false
        }
        const t = yield* read(thread)
        const queued = yield* brain.read(waitingRowsRead, thread)
        if (t !== null && (t.status === "running" || queued.length > 0)) {
          yield* halt
        }
        return true
      }),
    )
    return Effect.gen(function* stoppingThread() {
      for (let tries = 0; tries < 3; tries += 1) {
        const halted = yield* Effect.timeoutOption(halting, `${patience.lockMs} millis`)
        if (Option.isSome(halted)) {
          if (!halted.value) {
            yield* interrupt(thread)
          }
          return
        }
        yield* Effect.logWarning(`${thread}: held as it's stopped; its process is ended`)
        // What waits for the lock behind this doesn't start it again as it comes free.
        stops.add(thread)
        yield* force(thread)
      }
      // Held by something else than its program: it ends in the record all the same.
      yield* halt
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          stops.delete(thread)
        }),
      ),
    )
  }

  // Usage limits outlast a restart; a host whose limit lifted meanwhile is back. Being signed out
  // doesn't: it's found again at each start (an account added here, by its login; any other, by
  // its next turn), so a login that was signed out at the last start isn't held out for good.
  const restoreAccounts = Effect.fnUntraced(function* restoring() {
    for (const a of yield* brain.read(accountsRead)) {
      if (hosts.get(a.host)) {
        yield* hosts.learn(a.host, a.windows)
        if (a.problem === CANT_START) {
          // Held until its machine starts the program, which no reset time says.
          yield* holdUntil(a.host, CANT_START, startsThere)
        } else if (a.limitedUntil > Date.now() && a.problem !== "Signed out") {
          yield* hosts.limit(a.host, a.limitedUntil, a.problem)
          yield* fork(comeBack(a.host, a.limitedUntil))
        }
      }
    }
    for (const h of hosts.all) {
      yield* report(h.id)
    }
  })

  // A host held out for something of its machine's (signed out, its program gone): looked at
  // again every few minutes, by `back`, and up again once that says so. One look per host at once.
  const held = new Set<string>()
  const holdUntil = (
    id: string,
    problem: string,
    back: (host: Host) => Effect.Effect<boolean | null>,
  ) =>
    Effect.gen(function* holding() {
      yield* hosts.limit(id, Number.MAX_SAFE_INTEGER, problem)
      yield* report(id)
      if (held.has(id)) {
        return
      }
      held.add(id)
      const still = hosts.states.pipe(
        Effect.map(
          (states) => states.find((s) => s.account === hosts.account(id))?.problem === problem,
        ),
      )
      const looking = Effect.gen(function* looking() {
        // gap-filler: a login signed in again, or its program installed, on a machine sends the
        // core no word; only `back` asking it tells, so it's asked every few minutes.
        while (yield* still) {
          yield* Effect.sleep(HELD_LOOK)
          const host = hosts.get(id)
          // Its machine away: it's looked at again once it links back in.
          if (host !== undefined && (yield* back(host)) === true && (yield* still)) {
            yield* hosts.limit(id, 0)
            yield* report(id)
            yield* Effect.logInfo(`${id}: takes turns again (it was held out: ${problem})`)
          }
        }
      })
      yield* fork(
        looking.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.delete(id)
            }),
          ),
        ),
      )
    })

  /** A login a turn found signed out: held out of turns, as long as fits how it went out. */
  const holdSignedOut = (live: Live, result: string) =>
    Effect.gen(function* holdingSignedOut() {
      const found =
        providerOf(live.host) === "claude" && NO_LOGIN_FOUND.test(result)
          ? yield* loginFound(live.host)
          : null
      if (found === true) {
        yield* Effect.logWarning(`${live.host.id}: a turn found no login, but it's there now`)
      } else if (providerOf(live.host) === "claude" && live.host.token === undefined) {
        // Held out until its login is found there again, not for a while: Dec 7, a Mac's login
        // was lost with its Keychain, and each time a 10-minute hold lapsed the next turn went
        // back to it and failed (6 turns in 90 minutes).
        yield* holdUntil(live.host.id, "Signed out", loginFound)
      } else if (providerOf(live.host) === "claude") {
        // A lent login whose token was revoked: held out (every turn and triage batch going to
        // the others) until the core holds a new token for it, signed in again or refreshed, not
        // for a while: Dec 10, a 10-minute hold sent turns and triage back to two revoked logins.
        const ranOn = live.runner.until
        yield* holdUntil(live.host.id, "Signed out", (host) =>
          host.token === undefined
            ? Effect.succeed(null)
            : host.token.pipe(Effect.map((c) => c !== null && c.until !== ranOn)),
        )
      } else {
        yield* hosts.limit(live.host.id, Date.now() + 10 * MINUTE, "Signed out")
        yield* report(live.host.id)
      }
    })

  const comeBack = (id: string, until: number) =>
    Effect.andThen(Effect.sleep(Math.max(0, until - Date.now()) + 1000), report(id))

  // A host at its limit: threads running there stop and carry on elsewhere.
  const limit = (id: string, until: number): Effect.Effect<void> =>
    Effect.gen(function* limiting() {
      yield* hosts.limit(id, until)
      yield* report(id)
      yield* fork(comeBack(id, until))
      const account = hosts.account(id)
      for (const live of [...lives.values()].filter((l) => hosts.account(l.host.id) === account)) {
        if (live.turn) {
          const { thread } = live
          // Its end records its carry-on (`endWrites`); a one-off's, that the limit cut it, so its
          // caller can run it again elsewhere.
          yield* fork(interrupt(thread, LIMIT_OFF))
        } else {
          yield* lock(live.thread).withPermit(close(live))
        }
      }
    })

  // Detach runs in a link finalizer. A start can hold the permit through a slow read:
  // never make shutdown wait for it. Recheck the session and turn when it comes free.
  const closeDetached = (live: Live) =>
    lock(live.thread).withPermit(
      Effect.suspend(() => {
        if (stopping() || lives.get(live.thread) !== live || live.turn?.interrupted === true) {
          return Effect.void
        }
        return live.turn ? Effect.asVoid(fork(interrupt(live.thread, CUT_OFF))) : close(live)
      }),
    )

  // A machine gone: what ran there carries on where it fits now, from the record.
  hosts.onGone((machine) =>
    Effect.gen(function* handingOff() {
      if (stopping()) {
        return
      }
      for (const live of [...lives.values()].filter((l) => l.host.machine.id === machine)) {
        const { thread } = live
        if (live.once) {
          // Cut, not the user's Stop: its caller (a completion) runs it again elsewhere. As a
          // Stop, triage read each such cut as a failure (8 to 11 December 2026: a Mac's host
          // link dropping under a completion running there).
          yield* fork(interrupt(live.thread, CUT_OFF))
          continue
        }
        const t = live.turn
        // Already being ended (paused for an update, or the user's Stop): that end stands, and a
        // paused one carries on in the next core, not here.
        if (t?.interrupted === true) {
          continue
        }
        // Cut, not stopped: it carries on as what it was once a host can take it (`endWrites`).
        yield* fork(t ? interrupt(thread, CUT_OFF) : closeDetached(live))
      }
      // What waited for it goes where it fits now: another machine, or the core's own.
      yield* fork(drain)
    }),
  )

  // What waits for a host starts as soon as one can take it: a limit lifting, a machine linking
  // back, or another profile selected. Several at once: each start launches its session on a host
  // (seconds), and a deploy's carry-on one after another left the last of a dozen paused tasks
  // waiting 35 s (Dec 5). Each thread's own lock still keeps its start whole.
  const drain = Effect.gen(function* draining() {
    const before = [...awaited.keys()]
    const waiting = yield* brain.read(threadsWaitingRead)
    // One stopped or dropped meanwhile waits for nothing.
    for (const thread of before.filter((t) => !waiting.includes(t))) {
      awaited.delete(thread)
    }
    yield* Effect.forEach(waiting, kickSoon, { concurrency: DRAIN_STARTS, discard: true })
    yield* sayAwaited
  })

  // A machine linking in (the core just restarted, or it came back) takes what waits at once, not
  // at a later look: a deploy's carry-ons waited up to 5 s more for it (Dec 5).
  hosts.onAttach(() => Effect.asVoid(fork(drain)))

  // Once a machine that takes no turns may take one (hosts.ts NO_TURNS_AFTER_MS), what still waits
  // for a machine that's away goes to it.
  yield* fork(Effect.andThen(Effect.sleep(NO_TURNS_AFTER_MS + 1000), drain))

  // Another profile: turns under way on a provider it doesn't run them on pause, as for an update,
  // and carry on at once on the one it does.
  const move = Effect.gen(function* moving() {
    const running = [...lives.values()].filter((l) => !l.once && l.turn !== null)
    yield* Effect.forEach(
      running,
      (l) =>
        Effect.gen(function* movingOne() {
          const t = l.turn
          const row = yield* read(l.thread)
          const selected = yield* selection(row?.model ?? "heavy")
          if (t === null || selected.provider === providerOf(l.host)) {
            return
          }
          // On the overflow while every account of its own is at its limit: it would only start
          // here again.
          const own = yield* Effect.flip(hosts.pick(null, selected.provider)).pipe(Effect.option)
          if (own._tag === "Some" && own.value.limited) {
            return
          }
          // Its end records its carry-on (`endWrites`), which `drain` starts.
          yield* interrupt(l.thread, MOVED)
        }),
      { concurrency: "unbounded", discard: true },
    )
    yield* drain
  })

  // Every turn under way, interrupted at once as paused; each waits for its end (interrupt's 10 s,
  // then killed). One-off turns (completions) aren't carried on, so they're left to the stop.
  const pause = Effect.suspend(() => {
    const running = [...lives.values()].filter((l) => !l.once && l.turn !== null)
    return Effect.as(
      Effect.forEach(running, (l) => interrupt(l.thread, PAUSED), { concurrency: "unbounded" }),
      running.length,
    )
  })

  const ended = (turn: TurnId) =>
    Effect.suspend(() => {
      const waiter = waiters.get(turn)
      if (waiter) {
        return Deferred.await(waiter)
      }
      return brain
        .read(turnEndedRead, turn)
        .pipe(
          Effect.flatMap((e) => (e ? Effect.succeed(e) : Effect.die(new Error(`No turn ${turn}`)))),
        )
    })

  // Delegation: a task is a child thread. Any task, whoever started it, answers: an agent sees others' tasks (Elsewhere, Running, a link) and
  // asks after them. One with no record says whether it was ever opened.
  const known = (task: ThreadId) =>
    Effect.flatMap(read(task), (t) => {
      if (t?.parent) {
        return Effect.succeed(t)
      }
      return Effect.flatMap(brain.read(openedRead, task), (at) =>
        Effect.fail(
          at === null
            ? `No task ${task}: none by that id was ever started`
            : `No task ${task}: started ${new Date(at).toISOString()}, its record since removed`,
        ),
      )
    })

  const owned = (parent: ThreadId, task: ThreadId) =>
    Effect.flatMap(known(task), (t) =>
      t.parent === parent
        ? Effect.succeed(t)
        : Effect.fail(`Task ${task} is ${t.parent}'s: only it cancels it; task_steer reaches it`),
    )

  // Its parent, a thread above it, or the thread of the space it's in.
  const cancellable = (by: ThreadId, task: ThreadId) =>
    Effect.flatMap(known(task), (t) =>
      Effect.flatMap(brain.read(mayCancelRead, by, task), (may) =>
        t.parent === by || may
          ? Effect.succeed(t)
          : Effect.fail(
              `Task ${task} is ${t.parent}'s: it, a work above it or its space cancels it; task_steer reaches it`,
            ),
      ),
    )

  const delegateTask = (parent: ThreadId, a: DelegateArgs): Effect.Effect<TaskInfo, string> =>
    Effect.gen(function* delegating() {
      const key = a.clientRequestId ?? crypto.randomUUID()
      const id = ThreadId.make(
        `task-${createHash("sha256").update(`${parent}\n${key}`).digest("hex").slice(0, 12)}`,
      )
      const title = a.title ?? a.task.slice(0, 60)
      // In the space it names, else its parent's (`spaceFor`): one it doesn't file, placeOf walks up.
      const space = a.space === null ? null : yield* brain.read(spaceNamedRead, a.space)
      // A retry is the same task; a new one that's the same work as a running one is refused.
      const same = yield* brain.read(
        sameRead,
        parent,
        id,
        a.separate !== null,
        a.cwd,
        title,
        a.task,
      )
      if (same !== null) {
        return yield* Effect.fail(
          `Task ${same.thread} "${same.title}" is on this already. Steer it with task_steer, or give separate (how this one differs) to start it anyway.`,
        )
      }
      if (a.bypassed !== null) {
        yield* ingest([
          bypassEvent({
            check: "delegate_task",
            objections: ["dash"],
            reason: a.bypassed,
            work: parent,
          }),
        ])
      }
      // A task that names no model runs on the heavy tier, or, in the share while it lasts, on the
      // share's model: the same answer for a retry, by its id.
      const share = a.model === null ? yield* shareNow : null
      const shared =
        share !== null && inShare(id, share, Date.now()) && (yield* roomFor(share.model))
      const model = a.model ?? (shared ? share.model : "heavy")
      // Its effort must mean something where it runs, never dropped quietly.
      const refused = effortRefusal((yield* selection(model)).provider, a.effort)
      if (refused !== null) {
        return yield* Effect.fail(refused)
      }
      // Its receipt's seq is its opening, the one event a delegation writes, a retry's as well.
      const opened = yield* brain.dispatch({
        // The brain keeps command ids: a retry with the same clientRequestId is a no-op.
        id: `delegate:${id}`,
        type: Delegate.type,
        source: parent,
        payload: {
          thread: id,
          parent,
          title,
          cwd: a.cwd,
          // A task writes code as often as not: it runs on the heavy tier unless its delegator
          // names a model (astra, a model id), which pins its own subscription (route.ts).
          model,
          tools: a.tools,
          mode: a.mode,
          delegate: a.delegate,
          effort: a.effort,
        },
      })
      // Filed in the space its work is about: a tag on its opening, as a space's chat has.
      if (space !== null) {
        yield* ingest([
          event(`filed:${id}`, SpaceTagged.type, {
            seq: opened.seq,
            home: space,
            mentions: [],
            conversation: null,
            links: [],
          }),
        ])
      }
      // Its feed on, before it starts, so its first turn knows.
      if (a.updates) {
        yield* ingest([event(`updates:${id}`, ThreadUpdates.type, { thread: id, on: true })])
      }
      // Start it unless a first try already did.
      yield* patient(
        lock(id).withPermit(
          Effect.gen(function* startingTask() {
            const t = yield* read(id)
            const waits = yield* brain.read(waitingForRead, id)
            // No host now: it waits, queued, and starts once one can.
            if (t?.status === "idle" && !lives.get(id)?.turn && waits.length === 0) {
              yield* Effect.catchTag(start(id, a.task, ""), "NoHost", () => Effect.void)
            }
          }),
        ),
        patience.sendMs,
      )
      return info(yield* owned(parent, id))
    }).pipe(
      Effect.mapError((e) => {
        if (typeof e === "string") {
          return e
        }
        return e.reason
      }),
    )

  const cancelTask = (
    parent: ThreadId,
    task: ThreadId,
    why: string,
  ): Effect.Effect<TaskInfo, string> =>
    Effect.gen(function* cancelling() {
      const t = yield* cancellable(parent, task)
      const children = yield* brain.read(childrenRead, task)
      yield* Effect.forEach(children, (c) => Effect.ignore(cancelTask(task, c.thread, why)), {
        concurrency: "unbounded",
        discard: true,
      })
      yield* stop(task)
      // Its process goes too, whether or not it answered: nothing more is asked of it.
      const live = lives.get(task)
      if (live !== undefined) {
        yield* live.turn ? force(task) : close(live)
      }
      yield* ingest([
        event(`dropped:${task}:${crypto.randomUUID()}`, TaskDropped.type, {
          task,
          parent: t.parent ?? parent,
          why,
        }),
      ])
      return info(yield* known(task))
    })

  const steerTask = (parent: ThreadId, task: ThreadId, text: string, bypass: string | null) =>
    Effect.gen(function* steering() {
      const target = yield* known(task)
      const actor = yield* read(parent)
      if (config.report && actor?.turn) {
        const refusal = yield* config.report({
          thread: parent,
          turn: actor.turn,
          steering: true,
          title: target.title,
          text: `Steer ${task} (${target.title}, ${target.status}): ${text}`,
          ...(bypass !== null && { bypass }),
        })
        if (refusal !== null) {
          return yield* Effect.fail(refusal)
        }
      }
      // Recorded before it's sent: one its program never takes goes in with the next that does.
      const id = `steer:${task}:${crypto.randomUUID()}`
      const sent = yield* patient(
        Effect.catchTag(send(task, text, { id }), "NoHost", () => Effect.void),
        patience.kickMs,
      )
      if (Option.isNone(sent)) {
        return yield* Effect.fail(
          `${task} hasn't taken it in ${secs(patience.kickMs)} s: its program doesn't answer, or is still starting. Your message is kept and reaches it once it does, or once its program is restarted (by itself, within minutes), so don't send it again. task_cancel ends it either way.`,
        )
      }
      return info(yield* known(task))
    }).pipe(
      Effect.mapError((e) => {
        if (typeof e === "string") {
          return e
        }
        return e.reason
      }),
    )

  const standing = (task: ThreadId): Effect.Effect<TaskInfo, string> =>
    Effect.gen(function* standingTask() {
      const t = info(yield* known(task))
      const blocked = yield* brain.read(blockRead, task)
      if (blocked !== "") {
        return { ...t, blocked, status: t.status === "running" ? "running" : "blocked" }
      }
      return (yield* brain.read(stillGoingRead, task)) ? { ...t, status: "waiting" } : t
    })
  const delegation: Delegation = yield* makeDelegation({
    delegate: delegateTask,
    status: (_parent, task) => standing(task),
    block: (actor, task, reason) =>
      Effect.gen(function* blocking() {
        const t = yield* known(task)
        if (!task.startsWith("task-") || (actor !== task && actor !== t.parent)) {
          return yield* Effect.fail("Only a task or its direct parent may record its blocker")
        }
        const next = reason.trim().slice(0, 200)
        if ((yield* brain.read(blockRead, task)) !== next) {
          yield* ingest([
            event(`block:${task}:${crypto.randomUUID()}`, ThreadBlocked.type, {
              thread: task,
              reason: next,
            }),
          ])
        }
        return yield* standing(task)
      }),
    cancel: cancelTask,
    steer: steerTask,
    stage: (thread, stage) =>
      Effect.gen(function* staging() {
        const t = yield* read(thread)
        if (!t?.parent) {
          return yield* Effect.fail("Only a task has a stage")
        }
        yield* ingest([
          event(`staged:${thread}:${crypto.randomUUID()}`, ThreadStaged.type, {
            thread,
            stage: stage.trim().slice(0, 40),
          }),
        ])
        return { stage: stage.trim().slice(0, 40) }
      }),
  })

  const endCompletion = (t: Thread) =>
    Effect.gen(function* endingCompletion() {
      if (t.status === "running" && t.turn !== null) {
        const cut = { ...endOf({ ...newTurn(t), id: t.turn }, "interrupted", CUT_OFF), ms: 0 }
        yield* ingest([event(`${t.turn}:end`, TurnEnded.type, cut)])
      }
    })
  // What one thread a previous run left carries on with, or how it's tended now.
  const recoverThread = Effect.fnUntraced(function* recoveringThread(t: Thread) {
    // Internal completions have no caller after restart; never replay a gate or pre-read.
    if (isCompletion(t.thread)) {
      yield* endCompletion(t)
      return
    }
    // What carries on waits in the record as `carry:<turn>`, written with the end it carries on
    // from (`endWrites`), and `drain` starts it once the core serves. Two ends are this core's to
    // carry on: a turn still running in the record (the run before stopped or crashed under it),
    // which it ends as cut with its carry-on in one write, and one the deploy paused for it. Either
    // written again by a restart before it starts is the same event, recorded once.
    const { turn } = t
    if (t.status === "running" && turn !== null && t.result === PAUSED) {
      yield* ingest(
        yield* brain.read(carriedRead, t.thread, turn, { status: "interrupted", result: PAUSED }),
      )
    } else if (t.status === "running" && turn !== null) {
      const end = { ...endOf({ ...newTurn(t), id: turn }, "interrupted", CUT_OFF), ms: 0 }
      const carried = yield* brain.read(carriedRead, t.thread, turn, end)
      yield* ingest([event(`${turn}:end`, TurnEnded.type, end), ...carried])
    } else if (t.status === "failed" && BROKEN_SESSION.test(t.result)) {
      yield* fork(compact(t.thread))
    } else if (t.endedAt > 0) {
      yield* arm(t.thread, t.endedAt, t.context)
    }
  })
  // Recovery: what a previous run left.
  const recoverLeft = Effect.fnUntraced(function* recovering() {
    for (const m of new Set(hosts.all.map((h) => h.machine))) {
      const killed = yield* m.reap
      if (killed > 0) {
        yield* Effect.logInfo(`Killed ${killed} orphaned agent processes on ${m.id}`)
      }
    }
    for (const t of yield* brain.read(allThreadsRead)) {
      yield* recoverThread(t)
    }
  })
  yield* restoreAccounts()
  if (config.recover !== false) {
    yield* recoverLeft()
    // Work waiting for a host is looked at as room may have changed (the hosts say so: a turn
    // ended, a limit set or reset, an account or machine come or gone), one drain at a time.
    const drains = yield* Queue.sliding<true>(1)
    hosts.onChange(() => {
      Queue.offerUnsafe(drains, true)
    })
    yield* Queue.offer(drains, true)
    yield* fork(
      Effect.andThen(
        Effect.sleep(WAIT_RETRY),
        Stream.fromQueue(drains).pipe(Stream.runForEach(() => drain)),
      ),
    )
    yield* fork(
      // gap-filler: a quiet machine heard again (reachable once more) tells the hosts nothing, nor
      // does a kick that failed for its own reason; a sparse, jittered look covers those.
      Effect.forever(
        Effect.andThen(
          Effect.suspend(() => Effect.sleep(WAIT_LOOK + Math.random() * WAIT_LOOK * 0.1)),
          Queue.offer(drains, true),
        ),
      ),
    )
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closing = true
      for (const live of lives.values()) {
        live.runner.proc.kill()
      }
    }),
  )

  return {
    send,
    warm: (thread, options) => Effect.asVoid(warm(thread, options)),
    wake,
    kick: kickSoon,
    interrupt,
    stop,
    woken: (thread) => lives.get(thread)?.turn?.woken ?? false,
    answering: (thread) => lives.get(thread)?.turn?.answering ?? false,
    compact,
    ended,
    delegation: delegation.fetch,
    delegate: delegateTask,
    limit,
    pause,
    move,
  } satisfies SessionsShape
})

export class Sessions extends Context.Service<Sessions, SessionsShape>()("switch/Sessions") {
  static readonly layer = (config: SessionsConfig) => Layer.effect(Sessions, makeSessions(config))
}
