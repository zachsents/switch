import type { Permissions } from "./events.ts"

/**
 * Its built-in tools as Claude Code takes them: with Claude Code's subagents (Agent) whenever it
 * has tools. A thread keeps the permissions it opened with, so this reaches every open one, not
 * only those opened from now on.
 *
 * Agent isn't tied to `delegate`: that flag is delegate_task alone (a task's own children, which
 * outlive the turn). A subagent reports back within the turn, takes only the tools its thread has
 * (`--tools` bounds it) and can't start one of its own, so it never widens what a thread may do.
 * Tying it to delegate left every task started with `delegate: false` (most of a space's tasks,
 * the carried calls) without subagents, while its brief told it to fan independent items out to
 * them (Dec 2026: a task's three parallel lookups failed). Only a thread with no tools (a
 * completion, a check's look-only fix) goes without.
 */
export const builtIns = (p: Permissions) =>
  p.tools.length > 0 && !p.tools.includes("Agent") ? [...p.tools, "Agent"] : p.tools
