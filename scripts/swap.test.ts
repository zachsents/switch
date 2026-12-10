// A deploy's swap holds the core down only for what needs no core on the brain: never a VACUUM,
// which rewrites the whole brain. On Dec 10 one in the swap held the core down 434 s (8.3 GB to
// 6.0 GB), every host, client and extension refused meanwhile. This reads ship.sh: swap() and every
// function it calls, by name, down the tree.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"

const text = readFileSync(path.join(import.meta.dir, "ship.sh"), "utf-8")

// Each top-level function's body, comments left out.
const bodies = new Map<string, string>()
let name = ""
let lines: string[] = []
for (const line of text.split("\n")) {
  const start = /^(?<fn>[a-z_]+)\(\) \{(?<rest>.*)$/u.exec(line)
  if (start) {
    name = start.groups?.fn ?? ""
    lines = [start.groups?.rest ?? ""]
    if (line.trimEnd().endsWith("}") && line.includes("; }")) {
      bodies.set(name, lines.join("\n"))
      name = ""
    }
    continue
  }
  if (name === "") {
    continue
  }
  if (line === "}") {
    bodies.set(name, lines.join("\n"))
    name = ""
    continue
  }
  lines.push(line.replace(/(?:^|\s)#.*$/u, ""))
}

const reached = (from: string) => {
  const seen = new Set<string>()
  const todo = [from]
  while (todo.length > 0) {
    const next = todo.pop() ?? ""
    if (seen.has(next)) {
      continue
    }
    seen.add(next)
    const body = bodies.get(next) ?? ""
    for (const other of bodies.keys()) {
      if (new RegExp(`(^|[\\s;&|(\`$])${other}($|[\\s;&|)\`])`, "mu").test(body)) {
        todo.push(other)
      }
    }
  }
  return seen
}

test("ship.sh's functions are read", () => {
  expect(bodies.has("swap")).toBe(true)
  expect(reached("swap").has("stop_core")).toBe(true)
  expect(reached("swap").has("hold_brain")).toBe(true)
})

test("a swap never vacuums the brain", () => {
  for (const fn of reached("swap")) {
    const body = bodies.get(fn) ?? ""
    // VACUUM INTO writes a copy and leaves the brain as it is; a plain VACUUM rewrites it.
    expect({ fn, vacuums: /\bVACUUM\b(?!\s+INTO)/iu.test(body) }).toEqual({ fn, vacuums: false })
  }
})
