// The words a widget's Jot shows are held to the copy rules, wherever it's written; what it only holds
// (a default, a call's arguments, a condition, a script) isn't read.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const dir = mkdtempSync(path.join(tmpdir(), "captions-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})
/** What it finds in a file, as `line: why`. */
const found = (name: string, source: string) => {
  const file = path.join(dir, name)
  writeFileSync(file, source)
  const bin = path.join(import.meta.dir, "../bin/ui-captions.ts")
  const run = Bun.spawnSync([process.execPath, bin, file], { cwd: dir })
  rmSync(file)
  return [...run.stdout.toString().matchAll(/^\S+:(?<at>\d+): (?<why>[^:]+):/gmu)].map(
    (m) => `${m.groups?.at ?? ""}: ${m.groups?.why ?? ""}`,
  )
}

test("a .jot file's labels, subtitles, notes, empty states and placeholders", () => {
  const jot = `meta title:"Kilns" refresh:kiln.fired
card "Kilns" "Here is every kiln there is"
  caption "How each one is doing"
  input #to placeholder:"Type a name here" ="Tap to change it"
  button "Fire" !fire args:to="Tap to go now"
  text "Hot" when:(@state == "you can touch") // you can lie here
  tooltip "Copy the link"
  canvas
    \`\`\`js
    text("you can do this")
    \`\`\`
  empty "I find what bears on them"
`
  expect(found("a.jot", jot)).toEqual([
    "2: a dimmed caption decorates",
    "3: a dimmed caption decorates",
    "4: a placeholder says more than a word or two",
    "7: a tooltip says more than a control's one-word name",
    "12: speaks as the app (first person)",
  ])
})

test("a widget's jot, as it's written, made by a function, or named", () => {
  const source = `const mine = \`
text "Tap to open"
\`
export const widgets = [
  { name: "a", jot: mine },
  { name: "b", jot: () => \`text "{^n} lets you go"\` },
  { name: "c", jot: 'text "We like it"' },
  { name: "d", text: "Here you can" },
]
`
  expect(found("b.ts", source)).toEqual([
    "2: explains the interface",
    "6: explains the interface",
    "7: speaks as the app (first person)",
  ])
})
