// What a heartbeat calls failing. A single read Spotify answers with a 5xx, or one that never reaches
// it (a reset, a timeout), is a blip, not trouble: it's logged and kept on the beat (`missed`), but
// only BLIPS_TO_FAIL such reads in a row (about a minute apart, the failed-read pace) make the beat
// say `failing`. Anything else (not connected, a 4xx, a reply it can't read) is failing at once.
import { SpotifyError } from "./error.ts"

/** How many blips in a row make the beat say it's failing. */
export const BLIPS_TO_FAIL = 2

/** A failure that's Spotify's or the network's for a moment: a 5xx, or Spotify not reached. */
export const isBlip = (e: unknown) =>
  e instanceof SpotifyError && (e.status === 0 || (e.status >= 500 && e.status < 600))

/** What one account's beat says after a failed read: failing, or only missed, with the blips in a row so far. */
export const afterFailure = (e: unknown, problem: string, streak: number) => {
  const blips = isBlip(e) ? streak + 1 : 0
  return blips > 0 && blips < BLIPS_TO_FAIL
    ? { failing: null, missed: problem, blips }
    : { failing: problem, missed: null, blips }
}
