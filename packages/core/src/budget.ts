// What a space's conversation may spend on one call (pace.ts), apart so the guard hook (guard.ts)
// reads it without loading the core.

/**
 * A conversation's call budget. Measured Dec 10 over 30 days of turn.tool/turn.result pairs: the
 * extensions' calls in conversations, less those that run long, took 0.9 s at the median and 10.2 s
 * at the 95th percentile (969 calls); a shell command's 95th, 16 s. Past it, about one call a day
 * moves to a task.
 */
export const BUDGET_MS = 10_000
