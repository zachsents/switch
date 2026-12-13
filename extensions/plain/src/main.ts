// The plain extension: plain's apps' own MCP servers (`<app> mcp`, each relaying to its
// running app and launching it in the background when a tool needs it) as one server on stdio.
// Their tools and event types carry the app's prefix (`images_crop_to`,
// `plain.images.data.changed`).
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { Schema } from "effect"
import { EVENTS, isJson, SUBSCRIPTION, VERSION } from "switch-ext-kit"
import type { Json } from "switch-ext-kit"

import { lines, parse, spawnChild } from "./child.ts"
import type { Child } from "./child.ts"

// Only suite binaries, never an arbitrary bundle discovered in Applications.
const SUITE = ["images", "capture", "notes", "files", "reader", "people", "calendar", "shop", "clips"]

// xtask emits an XML Info.plist. A same-named app (Calendar, for example)
// is not a registration. A retired app is not a registration either.
const installed = (dir: string) => SUITE.flatMap((prefix) => {
  const name = prefix.charAt(0).toUpperCase() + prefix.slice(1)
  const contents = path.join(dir, `${name}.app`, "Contents")
  try {
    const plist = readFileSync(path.join(contents, "Info.plist"), "utf8")
    const identifier = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]
    const executable = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/u.exec(plist)?.[1]
    if (identifier === `com.plain.${prefix}` && executable === prefix) {
      return [{ name, prefix, binary: path.join(contents, "MacOS", prefix) }]
    }
  } catch {
    // Not installed here.
  }
  return []
})

const EXTENSION = "plain"
const field = (m: Json, key: string): Json => {
  const v = m[key]
  return isJson(v) ? v : {}
}
const list = (v: unknown): readonly Json[] => (Array.isArray(v) ? v.filter(isJson) : [])
const str = (v: unknown) => (typeof v === "string" ? v : "")

const write = (m: Json) => {
  process.stdout.write(`${JSON.stringify(m)}\n`)
}
const answer = (id: unknown, result: Json) => {
  write({ jsonrpc: "2.0", id, result })
}
const fail = (id: unknown, code: number, message: string) => {
  write({ jsonrpc: "2.0", id, error: { code, message } })
}

/** Client request ids by each child's own, for subscriptions' notifications and cancelling. */
const clientIds = new Map<string, unknown>()
const childIds = new Map<unknown, { child: Child; id: number }>()

const heard = (m: Json, child: Child) => {
  const method = str(m.method)
  if (m.id !== undefined && method !== "") {
    child.send(
      method === "ping"
        ? { jsonrpc: "2.0", id: m.id, result: {} }
        : { jsonrpc: "2.0", id: m.id, error: { code: -32_601, message: `No ${method}` } },
    )
    return
  }
  if (method.startsWith("notifications/events/")) {
    const params = field(m, "params")
    const meta = field(params, "_meta")
    const id = clientIds.get(`${child.prefix}:${String(meta[SUBSCRIPTION])}`)
    if (id === undefined) {
      return
    }
    const named =
      typeof params.name === "string" ? { name: `${EXTENSION}.${child.prefix}.${params.name}` } : {}
    write({ ...m, params: { ...params, ...named, _meta: { ...meta, [SUBSCRIPTION]: id } } })
    return
  }
  if (method === "notifications/resources/updated" && str(field(m, "params").uri).startsWith(`${child.prefix}://`)) {
    write(m)
    return
  }
  if (method === "notifications/progress" || method === "notifications/message") {
    write(m)
  }
}

const dir = process.env.PLAIN_APPS ?? path.join(homedir(), "Applications")
const children = new Map<string, Child>()
const missing: string[] = []
for (const app of installed(dir)) {
  const { binary } = app
  if (existsSync(binary)) {
    children.set(app.prefix, spawnChild(app, binary, heard))
  } else {
    missing.push(app.name)
    process.stderr.write(`${app.name} isn't installed in ${dir}: bun run apps\n`)
  }
}

/** Every this often, as its manifest's `heartbeat` promises. */
const BEAT = 5 * 60_000
const HEARTBEAT = `${EXTENSION}.heartbeat`
const heartbeatEntry = {
  name: HEARTBEAT,
  description: "",
  delivery: ["push"],
  inputSchema: { type: "object", properties: {} },
  payloadSchema: Schema.toJsonSchemaDocument(
    Schema.Struct({
      entity: Schema.Literal(`sense:${EXTENSION}`),
      summary: Schema.String,
      facts: Schema.Struct({ failing: Schema.NullOr(Schema.String), apps: Schema.Finite }),
    }),
  ).schema,
  _meta: { [VERSION]: 1 },
}

/** The client's `events/stream` requests for the heartbeat, each sent every beat. */
const beatTo = new Set<unknown>()

/** How it is: its apps' servers up, what isn't and why. */
const heartbeat = () => {
  const up = [...children.values()].filter((c) => !c.exited())
  const down = [
    ...missing.map((name) => `${name} isn't installed`),
    ...[...children.values()].filter((c) => c.exited()).map((c) => `${c.name} exited`),
  ]
  return {
    entity: `sense:${EXTENSION}`,
    summary: up.map((c) => c.name).join(", ") || "no apps",
    facts: { failing: down.length === 0 ? null : down.join("; "), apps: up.length },
  }
}

const beat = () => {
  const data = heartbeat()
  for (const id of beatTo) {
    write({
      jsonrpc: "2.0",
      method: "notifications/events/event",
      params: {
        eventId: randomUUID(),
        name: HEARTBEAT,
        timestamp: new Date().toISOString(),
        data,
        _meta: { [SUBSCRIPTION]: id },
      },
    })
  }
}
// periodic: each subscription's heartbeat, on its own clock.
const beating = setInterval(beat, BEAT)

/** A request to one child as the client's own: its answer under the client's id. */
const forward = async (child: Child, id: unknown, method: string, params: Json): Promise<Json> => {
  const key = (n: number) => `${child.prefix}:${n}`
  let sentAs = 0
  const response = await child.request(method, params, (n) => {
    sentAs = n
    clientIds.set(key(n), id)
    childIds.set(id, { child, id: n })
  })
  clientIds.delete(key(sentAs))
  childIds.delete(id)
  return { ...response, id }
}

/** Every child's result for one request: {} from one that failed. */
const everyone = async (method: string, params: Json) =>
  await Promise.all(
    [...children.values()].map(async (child) => ({
      child,
      result: field(await child.request(method, params), "result"),
    })),
  )

/** A prefixed name's child and the name it knows: `images_crop_to` is Images' `crop_to`. */
const route = (name: string, separator: string) => {
  const cut = name.indexOf(separator)
  const child = cut === -1 ? undefined : children.get(name.slice(0, cut))
  return child ? { child, name: name.slice(cut + separator.length) } : null
}

const tools = async () => {
  const all = await everyone("tools/list", {})
  return all.flatMap(({ child, result }) =>
    list(result.tools)
      .map((t) => {
        const name = `${child.prefix}_${str(t.name)}`
        return { ...t, name, title: `${child.name}: ${str(t.title)}` }
      }),
  )
}

const events = async () => {
  const all = await everyone("events/list", {})
  return [
    heartbeatEntry,
    ...all.flatMap(({ child, result }) =>
      list(result.events).map((e) => ({
        ...e,
        name: `${EXTENSION}.${child.prefix}.${str(e.name)}`,
        _meta: { ...field(e, "_meta"), [VERSION]: 1 },
      })),
    ),
  ]
}

const INSTRUCTIONS =
  "Installed Plain apps, with tools prefixed by app. Changes show in the app at once; an app that isn't running is launched in the background. Every tool returns the app's state after the change."

/** A response with its result changed, if it has one. */
const mapResult = (r: Json, f: (result: Json) => Json): Json =>
  isJson(r.result) ? { ...r, result: f(r.result) } : r

const empty = (id: unknown) => {
  answer(id, {})
}

const initialize = async (id: unknown, params: Json) => {
  const all = await everyone("initialize", params)
  const version = all.map(({ result }) => str(result.protocolVersion)).find((v) => v !== "")
  answer(id, {
    protocolVersion: version ?? str(params.protocolVersion),
    capabilities: { tools: {}, resources: { subscribe: true }, extensions: { [EVENTS]: { listChanged: false } } },
    serverInfo: { name: EXTENSION, version: "0.1.0" },
    instructions: INSTRUCTIONS,
  })
}

const callTool = async (id: unknown, params: Json) => {
  const name = str(params.name)
  const to = route(name, "_")
  if (!to) {
    answer(id, { content: [{ type: "text", text: `No tool ${name}` }], isError: true })
    return
  }
  const r = await forward(to.child, id, "tools/call", { ...params, name: to.name })
  write(widgetResult(r, to.child.prefix))
}

// Rewrite only component actions, never strings or action-like data in the model.
const widgetResult = (response: Json, prefix: string) => mapResult(response, (result) => {
  const resource = (item: Json): Json => {
    if (item.uri === `ui://${prefix}/widget` && typeof item.text === "string") {
      return { ...item, text: item.text.replaceAll('"watch_widget"', `"${prefix}_watch_widget"`) }
    }
    if (item.mimeType !== "application/a2ui+json" || typeof item.text !== "string") {
      return item
    }
    try {
      const messages: unknown = JSON.parse(item.text)
      const text = JSON.stringify(list(messages).map((message) => {
        const update = field(message, "updateComponents")
        if (!Array.isArray(update.components)) {
          return message
        }
        const components = list(update.components).map((component) => {
          const action = field(component, "action")
          const event = field(action, "event")
          if (typeof event.name !== "string") {
            return component
          }
          return { ...component, action: { ...action, event: { ...event, name: `${prefix}_${event.name}` } } }
        })
        return { ...message, updateComponents: { ...update, components } }
      }))
      return { ...item, text }
    } catch {
      return item
    }
  }
  if (Array.isArray(result.contents)) {
    return { ...result, contents: list(result.contents).map(resource) }
  }
  if (!Array.isArray(result.content)) {
    return result
  }
  return { ...result, content: list(result.content).map((part) =>
    isJson(part.resource) ? { ...part, resource: resource(part.resource) } : part) }
})

const resourceRequest = (method: string) => async (id: unknown, params: Json) => {
  const uri = str(params.uri)
  const to = uri.startsWith("ui://") ? route(uri.slice(5), "/") : route(uri, "://")
  if (!to) {
    fail(id, -32_002, `No resource ${uri}`)
    return
  }
  write(widgetResult(await forward(to.child, id, method, params), to.child.prefix))
}

const eventRequest = (method: string) => async (id: unknown, params: Json) => {
  if (str(params.name) === HEARTBEAT) {
    if (method === "events/stream") {
      beatTo.add(id)
      beat()
    } else {
      answer(id, { events: [] })
    }
    return
  }
  const to = route(str(params.name).replace(`${EXTENSION}.`, ""), ".")
  if (!to) {
    fail(id, -32_023, `No event type ${str(params.name)}`)
    return
  }
  const r = await forward(to.child, id, method, { ...params, name: to.name })
  write(
    mapResult(r, (result) => ({
      ...result,
      ...(Array.isArray(result.events) && {
        events: list(result.events).map((e) => ({
          ...e,
          name: `${EXTENSION}.${to.child.prefix}.${str(e.name)}`,
        })),
      }),
    })),
  )
}

const requests: Record<string, (id: unknown, params: Json) => void | Promise<void>> = {
  initialize,
  ping: empty,
  "logging/setLevel": empty,
  "resources/subscribe": resourceRequest("resources/subscribe"),
  "resources/unsubscribe": resourceRequest("resources/unsubscribe"),
  "tools/list": async (id) => {
    answer(id, { tools: await tools() })
  },
  "tools/call": callTool,
  "resources/list": async (id) => {
    const all = await everyone("resources/list", {})
    answer(id, { resources: all.flatMap(({ result }) => list(result.resources)) })
  },
  "resources/templates/list": async (id) => {
    const all = await everyone("resources/templates/list", {})
    answer(id, { resourceTemplates: all.flatMap(({ result }) => list(result.resourceTemplates)) })
  },
  "resources/read": resourceRequest("resources/read"),
  "events/list": async (id) => {
    answer(id, { events: await events() })
  },
  "events/stream": eventRequest("events/stream"),
  "events/poll": eventRequest("events/poll"),
}

const notifications: Record<string, (m: Json) => void> = {
  "notifications/initialized": (m) => {
    for (const child of children.values()) {
      child.send(m)
    }
  },
  "notifications/cancelled": (m) => {
    const params = field(m, "params")
    beatTo.delete(params.requestId)
    const sent = childIds.get(params.requestId)
    if (sent) {
      sent.child.send({ ...m, params: { ...params, requestId: sent.id } })
    }
  },
}

const handle = async (m: Json) => {
  const method = str(m.method)
  if (m.id === undefined) {
    notifications[method]?.(m)
    return
  }
  const run = requests[method]
  if (run) {
    await run(m.id, field(m, "params"))
  } else {
    fail(m.id, -32_601, `No method ${method}`)
  }
}

await lines(Bun.stdin.stream(), (line) => {
  const m = parse(line)
  if (m) {
    void handle(m)
  }
})
clearInterval(beating)
for (const child of children.values()) {
  child.kill()
}
