// What autonomy fills: memory, triage and the read of a task's report. The defaults keep the core running without it.
import type { SpaceId, StoredEvent, ThreadId, TurnId } from "@switch/brain"
import { Context, Effect, Layer } from "effect"

/** Takes how long a step of a turn's start took, in ms, for its line when it's slow. */
export type Step = (name: string, ms: number) => void

/** `effect`, its time given to `step` however it ends: cut off partway too. */
export const stepped = <A, E, R>(
  step: Step | undefined,
  name: string,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const t0 = performance.now()
    return Effect.ensuring(
      effect,
      Effect.sync(() => step?.(name, performance.now() - t0)),
    )
  })

export interface MemoryShape {
  /** The user's rules for a space (global, then the space's, inherited down the tree), whole, in its system prompt. */
  readonly core: (space: SpaceId) => Effect.Effect<string>
  /** What applies to this message, before it. */
  readonly recall: (space: SpaceId, text: string, step?: Step) => Effect.Effect<string>
}

export class Memory extends Context.Service<Memory, MemoryShape>()("switch/Memory") {
  static readonly none = Layer.succeed(Memory, {
    core: () => Effect.succeed(""),
    recall: () => Effect.succeed(""),
  })
}

/** A thread with a wake waiting for it in the record (`waitingEvent`), written with what woke it. */
export interface Wake {
  readonly thread: ThreadId
}

export interface TriageShape {
  /** Which of these events wake a turn. Called with each batch the brain commits, in order. */
  readonly wakes: (events: readonly StoredEvent[]) => Effect.Effect<readonly Wake[]>
  /** The fast path: wakes decided per event as they're committed, ahead of their batch. */
  readonly urgent?: (events: readonly StoredEvent[]) => Effect.Effect<readonly Wake[]>
  /**
   * The wake rules' bursts whose time has come, read, and when the next comes due (epoch ms), or
   * null: asked after each batch and again at that time.
   */
  readonly due?: Effect.Effect<{ readonly wakes: readonly Wake[]; readonly next: number | null }>
  /** What changed in a space after `seq`, as triage noted it: a read, never a model. The raw events when unset. */
  readonly delta?: (space: SpaceId, seq: number) => Effect.Effect<string>
  /** Where it reads on from after a restart (the last event it read), or null to start at the head. */
  readonly from?: Effect.Effect<number | null>
}

export class Triage extends Context.Service<Triage, TriageShape>()("switch/Triage") {
  /** Nothing wakes anything but a task's end, which wakes its parent as it's written (sessions.ts). */
  static readonly tasksOnly = Layer.succeed(Triage, {
    wakes: () => Effect.succeed([]),
  })
}

/** A task's report, as its turn ends: its last words, which go to the work that started it. */
export interface Report {
  readonly steering?: boolean
  readonly thread: ThreadId
  readonly turn: TurnId
  readonly title: string
  readonly text: string
  /** Why the check is wrong this time: the report's last line, `bypass: why`, or a steer's `bypass` (brain's bypass.ts). */
  readonly bypass?: string
}

export interface ReportsShape {
  /** Why the report goes back to its task before it reaches the user, or null to let it through. */
  readonly read: (report: Report) => Effect.Effect<string | null>
}

export class Reports extends Context.Service<Reports, ReportsShape>()("switch/Reports") {
  /** Every report goes through. */
  static readonly none = Layer.succeed(Reports, { read: () => Effect.succeed(null) })
}
