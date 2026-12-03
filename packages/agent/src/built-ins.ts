import type { Permissions } from "./events.ts"

/**
 * Its built-in tools as Claude Code takes them: with Claude Code's subagents (Agent) when it may
 * delegate and has tools. A thread keeps the permissions it opened with, so this reaches every
 * open one, not only those opened from now on.
 */
export const builtIns = (p: Permissions) =>
  p.delegate && p.tools.length > 0 && !p.tools.includes("Agent") ? [...p.tools, "Agent"] : p.tools
