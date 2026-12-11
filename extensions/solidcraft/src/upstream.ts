// SolidCraft's own MCP server (`solidcraft-cli mcp`), run as a child on stdio and spoken to as its
// client: JSON-RPC 2.0, one message a line. It starts again on the next call after it stops.
import { existsSync } from "node:fs"
import os from "node:os"

export type Json = Record<string, unknown>

/** A plain JSON object, or null. */
export const asJson = (value: unknown): Json | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : null

const jsonList = (value: unknown): Json[] =>
  Array.isArray(value) ? value.map(asJson).filter((v): v is Json => v !== null) : []

export interface UpstreamTool {
  readonly name: string
  readonly description: string
  readonly inputSchema: Json
  readonly annotations: Json
}

export interface ToolResult {
  readonly content: readonly Json[]
  readonly isError: boolean
  readonly structuredContent?: Json
}

/** How SolidCraft's CLI is run here: $SOLIDCRAFT_CLI, on PATH, the installed app, else uvx. */
export const locate = (): readonly string[] | null => {
  const given = process.env.SOLIDCRAFT_CLI
  if (given !== undefined && given !== "") {
    return [given]
  }
  const onPath = Bun.which("solidcraft-cli")
  if (onPath !== null) {
    return [onPath]
  }
  for (const app of [
    "/Applications/SolidCraft.app/Contents/MacOS/solidcraft-cli",
    `${os.homedir()}/Applications/SolidCraft.app/Contents/MacOS/solidcraft-cli`,
  ]) {
    if (existsSync(app)) {
      return [app]
    }
  }
  const uvx =
    Bun.which("uvx") ?? (existsSync("/opt/homebrew/bin/uvx") ? "/opt/homebrew/bin/uvx" : null)
  return uvx === null ? null : [uvx, "solidcraft"]
}

interface Waiting {
  readonly resolve: (value: Json) => void
  readonly reject: (error: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

/** A call may run this long: under the ten minutes an extension's tool has to answer. */
const CALL_MS = 9 * 60_000

export class Upstream {
  instructions = ""
  tools: readonly UpstreamTool[] = []
  /** Bumped at every start, so a caller can tell the session (and its open design) was lost. */
  generation = 0
  private proc: ReturnType<typeof Bun.spawn> | null = null
  private starting: Promise<void> | null = null
  private next = 1
  private readonly waiting = new Map<number, Waiting>()

  private readonly command: readonly string[]
  private readonly args: () => readonly string[]

  constructor(command: readonly string[], args: () => readonly string[]) {
    this.command = command
    this.args = args
  }

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && this.proc.signalCode === null
  }

  /** Started, or started now. */
  async ready(): Promise<void> {
    if (this.running && this.starting === null) {
      return
    }
    this.starting ??= this.start().finally(() => {
      this.starting = null
    })
    await this.starting
  }

  async call(name: string, args: Json): Promise<ToolResult> {
    await this.ready()
    const result = await this.request("tools/call", { name, arguments: args })
    return {
      content: jsonList(result.content),
      isError: result.isError === true,
      ...(asJson(result.structuredContent) !== null && {
        structuredContent: asJson(result.structuredContent) ?? {},
      }),
    }
  }

  /** Stopped, so the next call starts it again (with the folders as they are then). */
  stop(): void {
    this.proc?.kill()
    this.proc = null
  }

  private async start(): Promise<void> {
    this.stop()
    const proc = Bun.spawn([...this.command, ...this.args()], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    })
    this.proc = proc
    this.generation += 1
    void this.read(proc)
    void this.watch(proc)
    const init = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "switch-ext-solidcraft", version: "0.1.0" },
    })
    this.instructions = typeof init.instructions === "string" ? init.instructions : ""
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" })
    const listed = await this.request("tools/list", {})
    this.tools = jsonList(listed.tools).flatMap((t) =>
      typeof t.name === "string"
        ? [
            {
              name: t.name,
              description: typeof t.description === "string" ? t.description : "",
              inputSchema: asJson(t.inputSchema) ?? { type: "object", properties: {} },
              annotations: asJson(t.annotations) ?? {},
            },
          ]
        : [],
    )
  }

  private async watch(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const code = await proc.exited
    if (this.proc === proc) {
      this.proc = null
    }
    this.failAll(new Error(`SolidCraft stopped (exit ${code}); the next call starts a new session`))
  }

  private send(message: Json): void {
    const stdin = this.proc?.stdin
    if (stdin === undefined || stdin === null || typeof stdin === "number") {
      throw new Error("SolidCraft isn't running")
    }
    void stdin.write(`${JSON.stringify(message)}\n`)
    void stdin.flush()
  }

  private async request(method: string, params: Json): Promise<Json> {
    const id = this.next
    this.next += 1
    const { promise, resolve, reject } = Promise.withResolvers<Json>()
    const timer = setTimeout(() => {
      this.waiting.delete(id)
      reject(new Error(`SolidCraft didn't answer ${method} within ${CALL_MS / 60_000} minutes`))
    }, CALL_MS)
    this.waiting.set(id, { resolve, reject, timer })
    try {
      this.send({ jsonrpc: "2.0", id, method, params })
    } catch (error) {
      clearTimeout(timer)
      this.waiting.delete(id)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    return await promise
  }

  private failAll(error: Error): void {
    for (const [id, w] of this.waiting) {
      clearTimeout(w.timer)
      w.reject(error)
      this.waiting.delete(id)
    }
  }

  private async read(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const out = proc.stdout
    if (out === undefined || out === null || typeof out === "number") {
      return
    }
    const decoder = new TextDecoder()
    let buffer = ""
    for await (const chunk of out as ReadableStream<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true })
      let end = buffer.indexOf("\n")
      while (end !== -1) {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (line !== "") {
          this.receive(line)
        }
        end = buffer.indexOf("\n")
      }
    }
  }

  private receive(line: string): void {
    let parsed: unknown = null
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    const message = asJson(parsed)
    if (message === null) {
      return
    }
    const { id } = message
    if (typeof message.method === "string") {
      // A request of its own (roots, sampling): this client offers none.
      if (id !== undefined) {
        this.send({ jsonrpc: "2.0", id, error: { code: -32_601, message: "Not supported" } })
      }
      return
    }
    if (typeof id !== "number") {
      return
    }
    const w = this.waiting.get(id)
    if (w === undefined) {
      return
    }
    clearTimeout(w.timer)
    this.waiting.delete(id)
    const error = asJson(message.error)
    if (error === null) {
      w.resolve(asJson(message.result) ?? {})
    } else {
      w.reject(
        // Its JSON-RPC code as the cause, so a caller can tell Invalid params from a fault.
        new Error(typeof error.message === "string" ? error.message : JSON.stringify(error), {
          cause: error.code,
        }),
      )
    }
  }
}
