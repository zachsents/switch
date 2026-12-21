// An agent's kill by name is refused, whatever it would match: a pkill or killall, or a kill given
// what pgrep or ps lists in the same command. On Dec 21 a task's `pkill -x cat` cut a Mac off from
// its 21 extensions; on Dec 11 one with -f had ended every extension, Claude session and app there.
// What one process started, by its exact pid with no name (`pkill -P <pid>`), isn't by name.
import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { killsByName, scriptKillsByName } from "switch-ext-kit/kills"

const dir = mkdtempSync(path.join(tmpdir(), "kills-guard-"))
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})
const repo = path.resolve(import.meta.dir, "../../..")

const refused = [
  // As run on Dec 21 and Dec 11.
  `pkill -x cat`,
  `pkill -f "cat" -U someone -x 2>/dev/null; rm -f /tmp/x; cat ~/notes.md`,
  // Whatever the pattern or options, and whatever runs it.
  `cd app && pkill -f "vite --port 5173"; sleep 1; npm run dev`,
  `killall -9 node || true`,
  `/usr/bin/pkill node`,
  `sudo -u someone killall node`,
  `timeout 5s pkill node`,
  `nohup pkill -f server > /dev/null 2>&1 &`,
  `if curl -sf localhost:3000; then pkill -f server; fi`,
  `stop() { pkill -f server; }; stop`,
  `trap 'pkill -f server' EXIT`,
  // A parent's pid with a name too, one given by a listing, all but its own, or launchd's.
  `pkill -P $$ -x tail`,
  `pkill -P 4242 node`,
  `pkill -P $A $B`,
  `pkill -P $(pgrep -f server)`,
  `pgrep -f server | xargs -n1 pkill -P`,
  `P=$(pgrep server); pkill -P $P`,
  `pkill -v -P 4242`,
  `pkill -P 1`,
  `kill $(pgrep -P 1)`,
  `kill $(pgrep -P $$ tail)`,
  // A kill of what a listing gives: substituted, piped, or by a variable or a loop.
  `kill $(pgrep -f server.ts)`,
  `kill -9 \`pidof server\` 2>/dev/null`,
  `kill -9 $(ps aux | grep '[s]erver.ts' | awk '{print $2}')`,
  `pgrep -f server.ts | xargs kill`,
  `ps -axo pid,command | grep server | awk '{print $1}' | xargs -n1 kill -9`,
  `pgrep server | xargs -I {} kill {}`,
  `pgrep server | xargs -I{} sh -c 'kill {}'`,
  `for n in api web; do pgrep -f $n; done | xargs kill`,
  `for p in $(pgrep -f server); do kill $p; done`,
  `pgrep -f server | while read -r p; do kill "$p"; done`,
  `P=$(pgrep -f server | head -1); [ -n "$P" ] && kill "$P"`,
  `P=$(pgrep server); Q="$P 1"; echo "$Q"; kill -TERM \${Q}`,
  // Over ssh, in a shell's -c, in eval, and in a heredoc a shell runs.
  `ssh -o BatchMode=yes mini 'cd /tmp; pkill -f bun'`,
  `ssh mini pkill node`,
  `ssh mini "kill \\$(pgrep node)"`,
  `P=$(ssh mini 'pgrep node'); ssh mini "kill $P"`,
  `bash -lc "pkill node"`,
  `sh -c "kill $(pgrep node)"`,
  `eval "pkill node"`,
  `ssh mini bash <<'EOF'\npkill node\nEOF`,
  // A script the command writes and runs.
  `cat > /tmp/w.sh <<'EOF'\nnode x.ts &\npkill node\nEOF\nsh /tmp/w.sh`,
  `cat <<'EOF' > w.sh && bash w.sh\npkill node\nEOF`,
]
const allowed = [
  // By exact pid, recorded or read off a list.
  `kill 1234`,
  `kill -9 1234 5678`,
  `kill $PID`,
  `node server.ts & P=$!; sleep 1; kill $P; wait $P`,
  `node server.ts & echo $! > server.pid; curl -s localhost:3000; kill $(cat server.pid)`,
  `kill -- -$PGID`,
  // What one of its own started, by that one's pid alone.
  `pkill -P 4242`,
  `pkill -TERM -P "$server" 2>/dev/null; kill "$server"`,
  `[ -n "$P" ] && { pkill -9 -P$P; kill $P; } || true`,
  `pkill -P "$(cat server.pid)"; kill "$(cat server.pid)"`,
  `trap 'pkill -P $$' EXIT INT TERM; node a.ts & node b.ts & wait`,
  `ssh mini 'pkill -P 4242; kill 4242'`,
  `kill $(pgrep -P $$)`,
  `pgrep -P $P | xargs kill`,
  `tree() { for c in $(pgrep -P $1); do tree $c; done; kill $1; }; tree $P`,
  `kill %1; kill $(jobs -p)`,
  `for p in 1234 5678; do ps -p $p > /dev/null && kill $p; done`,
  `ssh mini 'kill 1234; sleep 1; pgrep -fl node'`,
  // By the port it listens on.
  `kill $(lsof -ti :5173)`,
  `lsof -ti tcp:5173 -sTCP:LISTEN | xargs kill`,
  // Listing, beside a kill of what it doesn't give too.
  `pgrep -fl "server.ts"`,
  `ps aux | grep server | awk '{print $2}' | head`,
  `for p in $(pgrep -x sleep); do ps -o ppid= -p $p; done`,
  `ps -o pid=,command= -p 1234; kill 1234; sleep 1; pgrep -fl server || echo gone`,
  `cmd=$(ps -o command= -p 1234); case "$cmd" in *server.ts*) kill 1234;; *) echo "$cmd";; esac`,
  `ps -p 1234 -o command= | grep -q server && kill 1234`,
  `node x.ts & P=$!; while kill -0 $P; do R=$(ps -o rss= -p $P); [ "$R" -gt 4000000 ] && kill $P; done`,
  `for p in $(pgrep -f server); do kill -0 $p && echo "$p is up"; done`,
  `which pkill; command -v killall; man pkill`,
  // Its words in quotes, a search or a file.
  `grep -rn "pkill -f" scripts | head`,
  `git grep -nwE "pkill|killall|pgrep" -- '*.sh' | grep -v pkill`,
  `git log --grep pkill -5`,
  `echo "never run pkill; killall is no better"; echo 'kill $(pgrep x)'`,
  `ls | xargs grep pkill`,
  `git commit -m "$(cat <<'EOF'\nGuard: refuse by-name kills\n\n1) pkill, killall\npkill -x cat isn't run\nkill $(pgrep x)\nEOF\n)"`,
  `git commit -F - <<'EOF'\nRefuse kills by name\n\npkill and killall\nEOF`,
  `# don't pkill node\nls`,
  // Refused wrongly on Dec 11: an ssh earlier on the line, a test's strings in python's heredoc.
  `ssh core 'readlink x'; printf '%s' '{"command":"pkill -f cat -U nobody -x"}' | grep -c .`,
  `python3 - <<'EOF'\ns = "ssh mini 'pkill -f bun -n'"\nEOF`,
  // Written, not run, over ssh too.
  `ssh core uptime; cat > notes.md <<'EOF'\npkill -f cat\nEOF`,
  `ssh core 'cat > notes.md' <<'EOF'\npkill -f cat\nEOF`,
]

test("a kill by name is refused, however it's run", () => {
  for (const c of refused) {
    expect([c, killsByName(c, dir) !== null]).toEqual([c, true])
  }
})

test("a kill by pid, a listing, and the words in quotes or a search run", () => {
  for (const c of allowed) {
    expect([c, killsByName(c, dir)]).toEqual([c, null])
  }
})

test("a script it runs is read, unless it's a repository's own or another language's", () => {
  writeFileSync(path.join(dir, "stop.sh"), "#!/bin/sh\ncd /tmp\npkill -f server\n")
  writeFileSync(path.join(dir, "stop.py"), "#!/usr/bin/env python3\npkill = 1\n")
  expect(killsByName("cd /tmp; sh stop.sh", dir)).toBe("a `pkill` by name, in stop.sh")
  expect(killsByName(`nohup ${dir}/stop.sh &`)).toBe("a `pkill` by name, in stop.sh")
  expect(killsByName("./stop.py", dir)).toBe(null)
  // Nor is a script on another machine.
  expect(killsByName("sh stop.sh", dir, () => null)).toBe(null)
  // A script's own first line says its language; a command's is a comment to the shell it's given.
  const python = "#!/usr/bin/env python3\npkill -f server\n"
  expect(scriptKillsByName(python)).toBe(null)
  expect(scriptKillsByName("#!/bin/zsh -e\npkill -f server\n")).toBe("a `pkill` by name")
  expect(killsByName(python)).toBe("a `pkill` by name")
  // The deploy's own script ends its job by name.
  expect(killsByName("sh scripts/ship.sh", repo)).toBe(null)
})

const hook = (command: string) => {
  const out = Bun.spawnSync(
    [process.execPath, path.join(import.meta.dir, "main.ts"), "guard", "--wipes"],
    {
      stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: dir })),
      env: { PATH: "/usr/bin:/bin", HOME: dir },
    },
  )
  return out.stdout.toString()
}

test("the hook says what to do instead", () => {
  const said = hook("pkill -x cat")
  expect(said).toContain('"permissionDecision":"deny"')
  expect(said).toContain("echo $! > cmd.pid")
  expect(said).toContain("pgrep -fl cmd")
  expect(hook("kill 1234; pgrep -fl cat")).toBe("")
  expect(hook("pkill -P 1234; kill 1234")).toBe("")
}, 60_000)
