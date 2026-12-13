// The browser extension's half in Chrome (or another Chromium browser), over native messaging to
// its half on this Mac. Eyes: it reports the page in front, and whether an agent is driving it.
// Hands (hands.js): agents drive tabs here through the debugger. Ported from Switchboard's
// extension. What goes wrong in it (an uncaught error, a rejection nobody caught, a console error
// or warning) goes to the Mac half too, which records it and raises it to the agent: otherwise only
// Chrome's Errors page would ever show it. A `test-error` from the Mac half throws one marked a test
// through that same path, proving it.

/** The native messaging port to the Mac half, while it's up. */
let port = null

/** What went wrong, waiting for the port; each distinct one is sent once per worker. */
const errors = { waiting: [], seen: new Set() }

/**
 * Sends what went wrong to the Mac half: its message, its stack trimmed, and its page's host only.
 * A test one goes every time.
 */
function reportError(source, message, stack, url, test = false) {
  const text = String(message ?? "").slice(0, 500)
  const key = `${source} ${text}`
  if (!text) return
  if (!test) {
    if (errors.seen.has(key) || errors.seen.size >= 50) return
    errors.seen.add(key)
  }
  let host = ""
  try {
    host = url ? new URL(url).host : ""
  } catch {}
  const manifest = chrome.runtime.getManifest()
  const error = {
    type: "error",
    source,
    message: text,
    stack: String(stack ?? "")
      .split("\n")
      .slice(0, 8)
      .join("\n")
      .slice(0, 1500),
    host,
    extension: manifest.name,
    version: manifest.version,
    build: manifest.version_name ?? null,
    test,
  }
  try {
    if (port) return port.postMessage(error)
  } catch {}
  if (errors.waiting.length < 20) errors.waiting.push(error)
}

const describe = (value) =>
  value instanceof Error ? `${value.name}: ${value.message}` : String(value)
self.addEventListener("error", (event) =>
  reportError(
    "worker",
    event.error ? describe(event.error) : event.message,
    event.error?.stack,
    event.filename,
    event.error?.test === true,
  ),
)
self.addEventListener("unhandledrejection", (event) =>
  reportError("worker", `Uncaught (in promise) ${describe(event.reason)}`, event.reason?.stack, ""),
)
for (const level of ["error", "warn"]) {
  const original = console[level].bind(console)
  console[level] = (...args) => {
    original(...args)
    const error = args.find((a) => a instanceof Error)
    reportError(`console.${level}`, args.map(describe).join(" "), error?.stack, "")
  }
}

importScripts("hands.js")

const HOST = "ax.switch.browser"
/** Installed from the Chrome Web Store (the store adds update_url), not loaded unpacked from the Mac half's files. */
const fromStore = "update_url" in chrome.runtime.getManifest()

function connect() {
  if (port) return
  try {
    port = chrome.runtime.connectNative(HOST)
  } catch {
    setTimeout(connect, 30000)
    return
  }
  port.onMessage.addListener(onMessage)
  port.onDisconnect.addListener(() => {
    // Why it went (the Mac half isn't here, or its relay ended): read, so Chrome doesn't count it an
    // error. It connects again on its own.
    void chrome.runtime.lastError
    port = null
    setTimeout(connect, 10000)
  })
  // The Mac half asks for a reload when it has written newer files than these (it stamps their hash as version_name).
  // A copy from the Chrome Web Store updates from the store instead, so it says it's one.
  const manifest = chrome.runtime.getManifest()
  port.postMessage({
    type: "hello",
    version: manifest.version_name ?? manifest.version,
    release: manifest.version,
    store: fromStore,
  })
  for (const error of errors.waiting.splice(0)) port.postMessage(error)
}

// The browser stops an idle worker, and the retry above with it: the alarm wakes it, and it connects again as it starts.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "reconnect" && !port) connect()
})
chrome.alarms
  .get("reconnect")
  .then((alarm) => alarm || chrome.alarms.create("reconnect", { periodInMinutes: 1 }))

/** Sends to the Mac half, if it's there. */
function emit(message) {
  port?.postMessage(message)
}

/**
 * Whether an agent is driving the tab: browser agents keep their tabs in a tab group with a
 * debugger attached. DevTools attaches one too, so the group is what tells the person's own tabs apart.
 */
async function driven(tab) {
  if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) return false
  const targets = await chrome.debugger.getTargets()
  return targets.some((target) => target.tabId === tab.id && target.attached)
}

/** Says what's in front; when none of the windows it can see is focused, it says so instead. */
async function report() {
  if (!port) return
  const window = await chrome.windows.getLastFocused().catch(() => null)
  if (!window?.focused || window.incognito) return emit({ type: "page", hidden: true })
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (tab?.incognito || tab?.windowId !== window.id) return emit({ type: "page", hidden: true })
  if (tab)
    emit({
      type: "page",
      url: tab.url || "",
      title: tab.title || "",
      agent: await driven(tab),
      hidden: false,
    })
}

chrome.tabs.onActivated.addListener(report)
chrome.tabs.onUpdated.addListener((_, change) => {
  if (change.url || change.title || change.groupId !== undefined) report()
})
chrome.windows.onFocusChanged.addListener(report)

/** Reloads from the files on disk, at most once in ten minutes, so files that failed to update can't loop it. */
async function reloadOnce() {
  if (fromStore) return
  const { reloadedAt } = await chrome.storage.local.get("reloadedAt")
  if (reloadedAt && Date.now() - reloadedAt < 10 * 60_000) return
  await chrome.storage.local.set({ reloadedAt: Date.now() })
  chrome.runtime.reload()
}

async function onMessage(message) {
  if (message.type === "call") return answer(message)
  if (message.type === "reload") return reloadOnce()
  if (message.type === "test-error") return throwTest()
}

/** Throws a deliberate error, uncaught, so the worker's own error reporting sends it marked a test. */
function throwTest() {
  const error = new Error("Test error from the Chrome extension")
  error.test = true
  setTimeout(() => {
    throw error
  })
}

/** One of the hands' calls, answered with its result or why it failed. */
async function answer({ id, method, params }) {
  try {
    const handler = hands[method]
    if (!handler) throw new Error(`the extension has no ${method}`)
    emit({ type: "reply", id, result: (await handler(params ?? {})) ?? null })
  } catch (error) {
    emit({ type: "reply", id, error: error instanceof Error ? error.message : String(error) })
  }
}

connect()
