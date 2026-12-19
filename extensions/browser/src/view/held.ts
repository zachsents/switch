// What the tab widget does with what the host tells it, apart from the page it runs in.

/** Said where the picture would be when nothing is held. */
export const NOTHING = "Nothing is held for you right now: a tab shows here when it waits on you"

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x)

/** The session the host's tool result says is held; "" when none is. */
export const heldSession = (result: unknown): string => {
  const data =
    isRecord(result) && isRecord(result.structuredContent) ? result.structuredContent : {}
  return typeof data.session === "string" ? data.session : ""
}

/** How long to wait before asking for a held tab's picture again after `failed` failures in a row. */
export const retryMs = (failed: number, idle: number) => Math.min(idle * 2 ** failed, 30_000)
