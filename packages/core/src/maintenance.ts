// Not a service boundary: the hook sees shell source (including ssh and heredocs), the
// stand-ins see expanded argv in a script. Neither is in an operator or deploy's path.
const SYSTEM =
  /\bsystemctl\b[^;&|\n]*\b(?:stop|restart|try-restart|reload-or-restart|kill|disable|mask|freeze|isolate)\b[^;&|\n]*\bswitch-core\b/u
const MAC =
  /\blaunchctl\b[^;&|\n]*\b(?:bootout|unload|stop|kill|disable|kickstart)\b[^;&|\n]*\bax\.switch\.core\b/u
const BULK = /\b(?:create\s+(?:unique\s+)?index|vacuum|reindex|drop\s+index)\b|\.restore\b/iu

export const maintenance = (source: string) => {
  const line = source.replaceAll(/\\\r?\n/gu, "").replaceAll(/['"]/gu, "")
  if (SYSTEM.test(line) || MAC.test(line)) {
    return "Do not stop the core for maintenance. Use the deploy for swaps, or operator recovery for an outage."
  }
  if (/\.switch\/brain\.db\b/u.test(line) && BULK.test(line)) {
    return "A bulk index or restore can block every send. Work on an isolated copy on a worker."
  }
  return null
}
