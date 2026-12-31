// What a call does is told from the text it carries: of a day's 521 held calls (Dec 30), most matched
// a trigger's word in a page, a written file, a message, a pattern or a link.
import { expect, test } from "bun:test"

import { acts, hasWord, lasting } from "./acts.ts"

const bash = (command: string) => acts("Bash", { command })
const app = (name: string, args: object, speaks = false) =>
  acts("mcp__apps__call_tool", { name, arguments: args }, speaks)

test("a command keeps what it runs", () => {
  for (const command of [
    "cd x && rm -rf build",
    "sh <<'E'\nrm -rf build\nE",
    "ssh box 'rm -rf build'",
    "ssh box sh -s <<E\nrm -rf build\nE",
    "echo 'rm -rf build' | sh",
    'echo "$(rm -rf build)"',
    "cat > clean.sh <<'E'\nrm -rf build\nE\nsh clean.sh",
    "git commit -m 'tidy' && rm -rf build",
    "echo it's fine; rm -rf build",
    "python3 - <<'E'\nimport os\nos.system('rm -rf build')\nE",
  ]) {
    expect(hasWord(bash(command), "rm -rf")).toBe(true)
    expect(lasting("Bash", bash(command))).toBe(true)
  }
})

test("a command loses what it only writes, says or looks for", () => {
  for (const command of [
    "cat > notes.md <<'E'\nrm -rf build\nE",
    "cat >> notes.md <<'E'\nrm -rf build\nE\ngit add notes.md",
    "git commit -m 'never rm -rf build'",
    "git commit -F - <<'E'\nnever rm -rf build\nE",
    "grep -rn 'rm -rf' scripts",
    "git grep -n 'rm -rf' -- scripts",
    "echo 'rm -rf build'",
    "ls # not rm -rf",
  ]) {
    expect(hasWord(bash(command), "rm -rf")).toBe(false)
  }
})

test("a tool's call is its instructions, not its bodies or links' queries", () => {
  const page = app("brain_publish", { id: "p", edits: [{ old: "a", new: "checkout" }] })
  expect(hasWord(page, "checkout")).toBe(false)
  expect(hasWord(page, "brain_publish")).toBe(true)
  expect(hasWord(app("job_note", { ref: "J", text: "waiting on" }), "waiting on")).toBe(false)
  const link = app("browser_act", { op: "navigate", url: "https://a.test/x?order=1" })
  expect(hasWord(link, "order")).toBe(false)
  const click = app("browser_act", { steps: [{ op: "click", match: "Place order" }] })
  expect(hasWord(click.toLowerCase(), "place order")).toBe(true)
  expect(lasting("mcp__apps__call_tool", click)).toBe(true)
  expect(hasWord(app("scripts_set", { run: "rm -rf build" }), "rm -rf")).toBe(true)
  // A send is its words.
  expect(hasWord(app("mail_send", { body: "the account number" }, true), "account number")).toBe(
    true,
  )
})

test("a word stands alone, with its endings", () => {
  expect(hasWord("each reach", "ach")).toBe(false)
  expect(hasWord("the product", "prod")).toBe(false)
  expect(hasWord("two orders", "order")).toBe(true)
  expect(hasWord("amazon_checkout", "checkout")).toBe(true)
  expect(hasWord("task-52988f", "ask")).toBe(false)
  expect(hasWord("ls /tmp/x", "/tmp")).toBe(true)
})
