// A shell loop that sleeps is polling, which a watch does without a turn: on Dec 8, with the rule
// in every task's context, three tasks still each wrote a loop over deploy.log within minutes. One
// reading of a command for it, shared by the core's hook on a turn's Bash command and the macOS
// extension's exec (on Dec 19 a task ran a `for … sleep` loop on a Mac through exec, past the hook).
import { readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// A heredoc's lines, unless a shell (sh, bash, zsh, ssh) runs them: what `cat` or `tee` writes to a
// file, over ssh too, or `python` reads, is data, not this command's own lines.
const HEREDOC =
  /^(?<head>[^\n]*?)<<-?\s*(?<q>['"]?)(?<tag>\w+)\k<q>(?<tail>[^\n]*)\n(?<body>[\s\S]*?)\n\s*\k<tag>\s*(?=\n|$)/gmu
const RUNS = /(?:^|[\s|;&(/])(?:sh|bash|zsh|ssh)(?=\s|$)(?!.*\b(?:cat|tee)\b)/u
/**
 * The words of a shell loop that sleeps, loosely: for a process's command line (loops.ts), whose
 * quoting is gone. A command's own text is read by `sleeps`.
 */
export const LOOP: RegExp =
  /\b(?:while|until|for)\b[\s\S]*?\bdo\b[\s\S]*?\bsleep\b[\s\S]*?\bdone\b/u

// Where a word is a command: a line's start, after a separator or an opening quote (ssh's or
// `sh -c`'s words), or after a keyword that begins a list (`do sleep 5`).
const CMD = String.raw`(?:^|[;&|(){}\n'"\x60]|\$\(|\b(?:do|then|else)\s)\s*`
const OPENS = new RegExp(`${CMD}(?:while|until|for)\\s`, "gmu")
const KEYWORDS = /(?:^|[;&|\n'"(])\s*(?<kw>do|done)(?=[\s;&|)'"]|$)/gmu
// `sleep` run, not named: `pgrep -x sleep` or `grep sleep` names it (Dec 8: a loop over
// `$(pgrep -x sleep)` was refused).
const SLEEP = new RegExp(`${CMD}(?:command\\s+|exec\\s+)?(?:\\S*/)?sleep(?=\\s|$)`, "mu")

/** Whether text runs `sleep` as a command inside the body of a while, until or for loop. */
export const sleeps = (text: string): boolean =>
  [...text.matchAll(OPENS)].some((open) => {
    const start = open.index + open[0].length
    let depth = 0
    let from = -1
    for (const k of text.slice(start).matchAll(KEYWORDS)) {
      const at = start + k.index + k[0].length
      if (k.groups?.kw === "do") {
        depth += 1
        from = depth === 1 ? at : from
      } else if (depth > 0) {
        depth -= 1
        if (depth === 0) {
          return SLEEP.test(text.slice(from, at - "done".length))
        }
      }
    }
    return false
  })

// Where a command starts: the line's start, after a separator, or after a wrapper that runs the rest.
const AT = String.raw`(?:^|[;&|(\n\x60]|\$\()\s*(?:(?:nohup|setsid|exec|time|command|caffeinate(?:\s+-\w+)*|env(?:\s+\w+=\S*)*)\s+)*`
const WORD = String.raw`(?<path>[^\s;&|()<>\x60'"]+|'[^']+'|"[^"]+")`
// A script a shell reads (`sh w.sh`, `bash -x w.sh`, `. w.sh`, `source w.sh`), or one run by its path.
const READ = new RegExp(`${AT}(?:sh|bash|zsh|dash|ksh|source|\\.)\\s+(?:-\\w+\\s+)*${WORD}`, "gmu")
const RUN = new RegExp(`${AT}(?<path>(?:~|\\.{1,2})?/[^\\s;&|()<>\u0060'"]+)`, "gmu")
// A heredoc written to a file: `cat > f <<EOF`, `cat <<EOF > f`, `tee f <<EOF`.
const WRITTEN = /(?:>{1,2}|\btee\s+(?:-a\s+)?)\s*(?<path>[^\s;&|()<>'"]+|'[^']+'|"[^"]+")/gu
const CD = /(?:^|[;&|(\n])\s*cd\s+(?<path>[^\s;&|()<>'"]+|'[^']+'|"[^"]+")/gmu

const unquote = (s: string) => s.replace(/^(?<q>['"])(?<in>.*)\k<q>$/su, "$<in>")
const resolve = (p: string, dir: string) =>
  path.resolve(dir, unquote(p).replace(/^~(?=\/|$)/u, os.homedir()))

// A text file's contents, if small: what the shell would read.
export const textOf = (file: string): string | null => {
  try {
    if (!statSync(file).isFile() || statSync(file).size > 1_000_000) {
      return null
    }
    const text = readFileSync(file, "utf-8")
    return text.includes("\0") ? null : text
  } catch {
    return null
  }
}

/** Whether a script's text is another language's, by its first line. */
export const foreign = (text: string): boolean =>
  /^#!(?!.*(?:\/|\s)(?:sh|bash|zsh|dash|ksh)\b)/u.test(text)

// Whether git tracks the file: a repository's own script, not one an agent just wrote.
const tracked = (file: string) =>
  Bun.spawnSync(["git", "-C", path.dirname(file), "ls-files", "--error-unmatch", file], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0

/**
 * What `find` finds in the lines a shell command runs: its own, or those of a script file it runs
 * (which it then names), unless git tracks that. `cwd` resolves relative paths; `read` gives a
 * script file's text, null for one that isn't here.
 */
export const inLines = (
  command: string,
  find: (text: string) => string | null,
  cwd: string = process.cwd(),
  read: (file: string) => string | null = textOf,
  depth = 0,
): string | null => {
  const written = new Map<string, string>()
  const own = command.replaceAll(
    HEREDOC,
    (_all, head: string, _q, _tag, tail: string, body: string) => {
      if (RUNS.test(head.split(/[;&|(]/u).at(-1) ?? "")) {
        return `${head}${tail}\n${body}`
      }
      for (const m of `${head}${tail}`.matchAll(WRITTEN)) {
        written.set(resolve(m.groups?.path ?? "", cwd), body)
      }
      return `${head}${tail}`
    },
  )
  const found = find(own)
  if (found !== null || depth > 1) {
    return found
  }
  const dirs = [cwd, ...[...own.matchAll(CD)].map((m) => resolve(m.groups?.path ?? "", cwd))]
  const scripts = [...own.matchAll(READ), ...own.matchAll(RUN)].map((m) => m.groups?.path ?? "")
  for (const file of scripts.flatMap((p) => dirs.map((dir) => resolve(p, dir)))) {
    const body = written.get(file) ?? read(file)
    const inner =
      body === null || foreign(body)
        ? null
        : inLines(body, find, path.dirname(file), read, depth + 1)
    if (inner !== null && !tracked(file)) {
      return `${inner}, in ${path.basename(file)}`
    }
  }
  return null
}

/** Whether a shell command, or a script it runs, loops with sleep: polling, which a watch does without a turn. */
export const sleepLoop = (command: string, cwd?: string): boolean =>
  !/^\s*PERSON_ASKED=/u.test(command) &&
  inLines(command, (text) => (sleeps(text) ? "a loop that sleeps" : null), cwd) !== null

export const SLEEP_LOOP: string =
  "A loop that sleeps is polling: wait for a deploy with autonomy expect `when` on the `deploy.landed` event (payload.release is the live sha), or for anything else, a script (scripts_set) that fires an event when it happens, and expect on that."
