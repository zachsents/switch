// A shell loop that sleeps is polling, which a watch does without a turn: on Dec 8, with the rule
// in every task's context, three tasks still each wrote a loop over deploy.log within minutes. One
// reading of a command for it, shared by the core's hook on a turn's Bash command and the macOS
// extension's exec (on Dec 19 a task ran a `for … sleep` loop on a Mac through exec, past the hook).
import { readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// A heredoc's lines, unless a shell (sh, bash, zsh, ssh) runs them: what `cat` or `tee` writes to a
// file, or `python` reads, is data, not this command's loop.
const HEREDOC =
  /^(?<head>[^\n]*?)<<-?\s*(?<q>['"]?)(?<tag>\w+)\k<q>[^\n]*\n[\s\S]*?\n\s*\k<tag>\s*(?=\n|$)/gmu
const RUNS = /(?:^|[\s|;&(/])(?:sh|bash|zsh|ssh)(?=\s|$)/u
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

// Whether git tracks the file: a repository's own script, not one an agent just wrote.
const tracked = (file: string) =>
  Bun.spawnSync(["git", "-C", path.dirname(file), "ls-files", "--error-unmatch", file], {
    stdout: "ignore",
    stderr: "ignore",
  }).exitCode === 0

/**
 * Whether a shell command loops with sleep: polling, which a watch does without a turn. A script
 * file it runs counts as its own lines, unless git tracks it; `cwd` resolves relative paths.
 */
export const sleepLoop = (command: string, cwd: string = process.cwd(), depth = 0): boolean => {
  if (/^\s*PERSON_ASKED=/u.test(command)) {
    return false
  }
  const written = new Map<string, string>()
  const own = command.replaceAll(HEREDOC, (all: string, head: string, _q: string, tag: string) => {
    if (RUNS.test(head)) {
      return all
    }
    const body = all.slice(all.indexOf("\n") + 1, all.lastIndexOf(tag))
    for (const m of head.matchAll(WRITTEN)) {
      written.set(resolve(m.groups?.path ?? "", cwd), body)
    }
    return head
  })
  if (sleeps(own)) {
    return true
  }
  if (depth > 1) {
    return false
  }
  const dirs = [cwd, ...[...own.matchAll(CD)].map((m) => resolve(m.groups?.path ?? "", cwd))]
  const scripts = [...own.matchAll(READ), ...own.matchAll(RUN)].map((m) => m.groups?.path ?? "")
  return scripts.some((p) =>
    dirs.some((dir) => {
      const file = resolve(p, dir)
      const body = written.get(file) ?? textOf(file)
      return body !== null && sleepLoop(body, path.dirname(file), depth + 1) && !tracked(file)
    }),
  )
}

export const SLEEP_LOOP: string =
  "A loop that sleeps is polling: wait for a deploy with autonomy expect `when` on the `deploy.landed` event (payload.release is the live sha), or for anything else, a script (scripts_set) that fires an event when it happens, and expect on that."
