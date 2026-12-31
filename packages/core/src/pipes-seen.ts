// What a kept run's pipes held when it stopped answering, for its log. Dec 19 10:35 to 10:40 a run on
// a Mac answered no ping for three minutes while it was idle, and its log showed only the host's own
// ends of its pipes (lsof by the host's pid and a supervisor that had closed them): nothing said
// whether the host's writes never reached the pipe or the run never read them. Each pipe now says
// who holds it and how many bytes wait in it unread: bytes waiting in its stdin are the run not
// reading; none, with pings unanswered, is the host's writes not arriving; bytes waiting in its
// stdout are the host not reading it.
import { existsSync } from "node:fs"
import path from "node:path"

/** FIONREAD, by the platform: the bytes waiting in a pipe. */
const FIONREAD = process.platform === "darwin" ? "0x4004667f" : "0x541B"

/** Opened without blocking and never read: what's in the pipe stays for its reader. */
const PERL = `use Fcntl; for my $p (@ARGV) { my $n = -1; if (sysopen(my $f, $p, O_RDONLY | O_NONBLOCK)) { my $b = pack("L", 0); $n = unpack("L", $b) if ioctl($f, ${FIONREAD}, $b); close($f) } print "$n\\n" }`

/** What a program says; one stuck holds up whoever asks no more than `ms`. */
export const run = async (argv: readonly string[], ms = 3000) => {
  const p = Bun.spawn([...argv], { stdout: "pipe", stderr: "ignore" })
  const stuck = setTimeout(() => {
    p.kill()
  }, ms)
  const out = await new Response(p.stdout).text()
  clearTimeout(stuck)
  return out
}

/** The bytes waiting unread in each of these named pipes; -1 for one that couldn't be looked at. */
export const waiting = async (pipes: readonly string[]) => {
  if (pipes.length === 0) {
    return []
  }
  const out = await run(["/usr/bin/perl", "-e", PERL, ...pipes])
  const said = out.trim().split("\n")
  return pipes.map((_, i) => {
    const n = Number(said[i])
    return Number.isInteger(n) ? n : -1
  })
}

/** A kept run's pipes (`<dir>/<prefix>in` and `out`): what waits in each, and every process holding them. */
export const pipesSeen = async (dir: string, prefix: string) => {
  try {
    const pipes = ["in", "out"]
      .map((end) => path.join(dir, `${prefix}${end}`))
      .filter((p) => existsSync(p))
    if (pipes.length === 0) {
      return "pipes: none"
    }
    const counts = await waiting(pipes)
    // By this user's processes, as lsof finds no named pipe by its name.
    const listed =
      process.platform === "darwin"
        ? await run(["/usr/sbin/lsof", "-n", "-P", "-u", String(process.getuid?.() ?? "")])
        : ""
    const held = listed
      .split("\n")
      .filter((l) => pipes.some((p) => l.endsWith(p)))
      .map((l) => l.replaceAll(/\s+/gu, " ").trim())
    const unread = pipes
      .map((p, i) => `${path.basename(p)} ${counts[i] ?? -1} bytes unread`)
      .join(", ")
    return `pipes: ${unread}; held: ${held.join(" | ") || "not looked at here"}`
  } catch (error) {
    return `pipes: ${String(error)}`
  }
}
