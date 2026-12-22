// Its host going closes this extension's stdin, and the host waits for the process to end. One that
// followed a running job went on until that job was over: what waits for the job is its child.
import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

test("its process ends as its stdin closes, though a job it follows still runs", async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "hosts-ends-"))
  const job = Bun.spawn(["sleep", "60"])
  const extension = Bun.spawn([process.execPath, path.join(import.meta.dir, "main.ts")], {
    cwd: folder,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const say = async (m: Record<string, unknown>) => {
    await extension.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
    await extension.stdin.flush()
  }
  try {
    await say({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "switch", version: "1" },
      },
    })
    await say({ method: "notifications/initialized" })
    const watched = { name: "watch", arguments: { name: "long", pid: job.pid, notify: false } }
    await say({ id: 2, method: "tools/call", params: watched })
    // Its answer comes after a look at the jobs, which follows the new one.
    await say({ id: 3, method: "tools/call", params: { name: "status", arguments: {} } })
    let heard = ""
    for await (const chunk of extension.stdout) {
      heard += new TextDecoder().decode(chunk)
      if (/"id":3\b/u.test(heard)) {
        break
      }
    }
    expect(heard).toContain("long")
    await extension.stdin.end()
    const ended = await Promise.race([
      extension.exited,
      Bun.sleep(3000).then(() => "still running 3 s on"),
    ])
    expect(ended).toBe(0)
  } finally {
    job.kill("SIGKILL")
    extension.kill("SIGKILL")
    rmSync(folder, { recursive: true, force: true })
  }
}, 20_000)
