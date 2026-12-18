// What a heartbeat calls failing. A closed connection that redials within seconds is a blip, not
// trouble: every close is still logged as it happens, but only a workspace down past OUTAGE_MS
// (several redials failed in a row) or a failed catch-up makes the beat say `failing`.

/** How long a workspace may be down before its beat says it's failing: past the redial backoff's first tries. */
export const OUTAGE_MS = 30_000

export interface Down {
  readonly workspace: string
  readonly live: boolean
  readonly error: string | null
  readonly downSince: number | null
}

/** Why the beat is failing now, or null: workspaces down past OUTAGE_MS, and a failed catch-up. */
export const failingOf = (
  all: readonly Down[],
  catchUpError: string | null,
  now: number,
): string | null => {
  if (all.length === 0) {
    return "No Slack workspace connected"
  }
  const problems = [
    ...all
      .filter((s) => !s.live && s.error !== null && now - (s.downSince ?? now) >= OUTAGE_MS)
      .map((s) => `${s.workspace}: ${s.error ?? ""}`),
    ...(catchUpError === null ? [] : [catchUpError]),
  ]
  return problems.length === 0 ? null : problems.join("; ")
}
