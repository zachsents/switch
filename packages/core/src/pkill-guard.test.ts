// A pkill or pgrep with an option after its pattern is refused: macOS reads those as more patterns.
// On Dec 11 a task's `pkill -f "cat" -U $USER -x` killed every extension, Claude session and app of
// the user's on a Mac. So is a pkill -f whose pattern matches the user's name or home folder.
import { expect, test } from "bun:test"

import { pkillMisordered, pkillRefusal } from "./pkill.ts"

const me = { user: "someone", home: "/Users/someone" }

const refused = [
  // As written on Dec 11, with the user's name.
  `pkill -f "cat" -U someone -x 2>/dev/null; rm -f /tmp/x; cat ~/notes.md`,
  `pkill node -9`,
  `sleep 1; pkill -f 'vite dev' -n`,
  `ssh mini 'pkill -f bun --signal TERM'`,
  `nohup /usr/bin/pkill -f server -U someone &`,
  // pgrep reads them the same: its pids go to a kill.
  `kill $(pgrep -f cat -U someone)`,
  // A -f pattern every process run from the user's home folder has.
  `pkill -f someone`,
  `pkill -f /Users/someone`,
  `pkill -U someone -f 'Users/some'`,
  `pkill -f .`,
  `ssh mini 'cd /tmp; pkill -f bun -n'`,
  `ls; ssh mini "pkill -f bun -n"`,
  // A heredoc a shell runs is commands.
  `ssh mini bash <<'EOF'\npkill -f bun -n\nEOF`,
]
const allowed = [
  `pkill -U someone -x -f cat`,
  `pkill -f "vite --port 5173"`,
  `pkill -9 -f 'bun run dev'`,
  `pkill -f -- -x`,
  `pkill --signal TERM -f server`,
  `pgrep -U someone -f cat`,
  `pkill -U someone node`,
  `pkill -f /Users/someone/scratch/serve.ts`,
  `echo "pkill -f cat -U someone"`.replace("echo ", "grep -n "),
  `git log --grep pkill -5`,
  // Data in quotes, an ssh earlier on the line notwithstanding (Dec 11: refused).
  `ssh core 'readlink x'; printf '%s' '{"command":"pkill -f cat -U nobody -x"}' | grep -c .`,
  // A heredoc no shell runs is data: a test's strings, a file's text (Dec 11: refused).
  `python3 - <<'EOF'\ns = "ssh mini 'pkill -f bun -n'"\nEOF`,
  `cat > notes.md <<'EOF'\npkill -f cat -U someone -x\nEOF`,
]

test("a pkill with an option after its pattern is refused", () => {
  for (const command of refused) {
    expect({ command, refused: pkillMisordered(command, me) !== null }).toEqual({
      command,
      refused: true,
    })
  }
})

test("a pkill with its options first, or no pkill run, isn't", () => {
  for (const command of allowed) {
    expect({ command, refused: pkillMisordered(command, me) !== null }).toEqual({
      command,
      refused: false,
    })
  }
})

test("its refusal names what would be patterns and the command with its options first", () => {
  const found = pkillMisordered(`pkill -f "cat" -U someone -x 2>/dev/null`, me)
  expect(found).toEqual({
    program: "pkill",
    options: ["-f", "-U", "someone", "-x"],
    patterns: ["cat"],
    late: ["-U", "someone", "-x"],
    broad: "someone",
  })
  const why = found === null ? "" : pkillRefusal(found)
  expect(why).toContain("here -U someone -x would be patterns too")
  expect(why).toContain("`pkill -f -U someone -x cat`")
})

test("a -f pattern matching the home folder is refused, saying what to name instead", () => {
  const found = pkillMisordered(`pkill -f /Users/someone`, me)
  expect(found?.broad).toBe("/Users/someone")
  expect(found === null ? "" : pkillRefusal(found)).toContain("its script's full path")
})
