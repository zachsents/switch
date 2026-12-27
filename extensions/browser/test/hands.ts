// The Chrome extension's own hands (extension/hands.js), run against a stand-in for Chrome: its tabs,
// storage and clock, no browser. `call` is what the Mac half calls them by, over JSON as the relay
// passes it.
import { readFileSync } from "node:fs"
import path from "node:path"
import vm from "node:vm"

import type { Json } from "../src/chrome.ts"
import { isJson } from "../src/chrome.ts"

const SOURCE = readFileSync(path.join(import.meta.dir, "..", "extension", "hands.js"), "utf-8")

interface FakeTab {
  id: number
  url: string
  title: string
  windowId: number
  groupId: number
  active: boolean
  /** Its viewport's; 0 when Chrome has never laid it out. */
  width: number
}

const event = () => ({ addListener: () => null, removeListener: () => null })

/** What Chrome answers a command on a tab whose page is loaded and still. */
const answerOf = (method: string, tab: FakeTab): Json => {
  if (method === "Page.getLayoutMetrics") {
    return { cssVisualViewport: { clientWidth: tab.width, clientHeight: tab.width } }
  }
  if (method === "Page.getFrameTree") {
    return { frameTree: { frame: { id: String(tab.id) } } }
  }
  if (method === "Page.createIsolatedWorld") {
    return { executionContextId: tab.id }
  }
  return method === "Runtime.evaluate"
    ? { result: { value: { ready: "complete", idle: 1000 } } }
    : {}
}

export const fakeHands = () => {
  let next = 100
  let ahead = 0
  const tabs = new Map<number, FakeTab>()
  const stored: Json = {}
  /** Every debugger command a tab was sent, to see that none acted on a page. */
  const sent: { tab: number; method: string }[] = []
  const attached = new Set<number>()
  const detaching: ((target: { tabId: number }, reason: string) => void)[] = []
  const replacing: ((added: number, removed: number) => void)[] = []
  const hearing: ((source: { tabId: number }, method: string, params: Json) => void)[] = []
  const creating: ((tab: FakeTab & { openerTabId: number }) => void)[] = []
  /** A tab closing takes the debugger with it, which Chrome says. */
  const close = (id: number) => {
    tabs.delete(id)
    if (attached.delete(id)) {
      for (const listener of detaching) {
        listener({ tabId: id }, "target_closed")
      }
    }
  }
  const tabOf = (id: number) => {
    const tab = tabs.get(id)
    if (tab === undefined) {
      throw new Error(`No tab with id: ${id}`)
    }
    return tab
  }
  const activate = (id: number) => {
    for (const t of tabs.values()) {
      t.active = t.id === id
    }
  }
  const create = (url: string, isActive: boolean, width = 1200) => {
    next += 1
    tabs.set(next, { id: next, url, title: url, windowId: 1, groupId: -1, active: false, width })
    if (isActive) {
      activate(next)
    }
    return tabOf(next)
  }
  const chrome = {
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      query: async () => await Promise.resolve([]),
      update: async () => await Promise.resolve({}),
    },
    alarms: { create: () => null, onAlarm: event() },
    idle: { queryState: async () => await Promise.resolve("idle") },
    storage: {
      local: {
        get: async (keys: string | string[]) => {
          const wanted = [keys].flat()
          return await Promise.resolve(
            Object.fromEntries(wanted.filter((k) => k in stored).map((k) => [k, stored[k]])),
          )
        },
        set: async (values: Json) => {
          Object.assign(stored, structuredClone(values))
          await Promise.resolve()
        },
      },
    },
    windows: {
      getLastFocused: async () => await Promise.resolve({ id: 1, focused: true, incognito: false }),
      get: async () => await Promise.resolve({ id: 1, focused: true }),
      update: async () => await Promise.resolve({}),
    },
    debugger: {
      attach: async ({ tabId }: { tabId: number }) => {
        attached.add(tabOf(tabId).id)
        await Promise.resolve()
      },
      detach: async ({ tabId }: { tabId: number }) => {
        attached.delete(tabId)
        await Promise.resolve()
      },
      sendCommand: async ({ tabId }: { tabId: number }, method: string, params?: Json) => {
        sent.push({ tab: tabId, method })
        if (method === "Page.navigate") {
          Object.assign(tabOf(tabId), { url: params?.url, title: params?.url })
        }
        return await Promise.resolve(answerOf(method, tabOf(tabId)))
      },
      onEvent: {
        addListener: (listener: (typeof hearing)[number]) => {
          hearing.push(listener)
        },
      },
      onDetach: {
        addListener: (listener: (typeof detaching)[number]) => {
          detaching.push(listener)
        },
      },
    },
    tabs: {
      get: async (id: number) => await Promise.resolve({ ...tabOf(id) }),
      query: async () => await Promise.resolve([...tabs.values()].map((t) => ({ ...t }))),
      create: async (o: { url: string; active: boolean }) =>
        await Promise.resolve({ ...create(o.url, o.active) }),
      update: async (id: number, o: { active?: boolean }) => {
        if (o.active === true) {
          activate(id)
        }
        return await Promise.resolve({ ...tabOf(id) })
      },
      remove: async (id: number) => {
        close(id)
        await Promise.resolve()
      },
      group: async () => await Promise.resolve(7),
      ungroup: async () => await Promise.resolve(null),
      onUpdated: event(),
      onActivated: event(),
      onCreated: {
        addListener: (listener: (typeof creating)[number]) => {
          creating.push(listener)
        },
      },
      onReplaced: {
        addListener: (listener: (typeof replacing)[number]) => {
          replacing.push(listener)
        },
      },
    },
  }
  class Clock extends Date {
    static override now() {
      return Date.now() + ahead
    }
  }
  const context = vm.createContext({
    chrome,
    emit: () => null,
    console,
    setTimeout,
    clearTimeout,
    Date: Clock,
  })
  vm.runInContext(`${SOURCE}\nglobalThis.out = { hands, tidy }`, context)
  const hand = async (method: string, params: Json) => {
    Object.assign(context, { asked: JSON.stringify({ method, params }) })
    const said: unknown = await vm.runInContext(
      `(async () => {
        const { method, params } = JSON.parse(asked)
        try { return JSON.stringify({ result: (await out.hands[method](params)) ?? null }) }
        catch (e) { return JSON.stringify({ error: e.message }) }
      })()`,
      context,
    )
    const reply: unknown = JSON.parse(String(said))
    if (isJson(reply) && typeof reply.error === "string") {
      throw new TypeError(reply.error)
    }
    return isJson(reply) ? reply.result : null
  }
  return {
    call: hand,
    tabs,
    sent,
    /** The tab a session is on, by its own word. */
    on: async (session: string) => {
      const t = await hand("tab", { session })
      return isJson(t) && typeof t.tabId === "number" ? tabOf(t.tabId) : null
    },
    /** The user opens a tab at the Mac's screen, there with the size `width`. */
    openByHand: (url: string, width?: number) => create(url, false, width).id,
    /**
     * A page opens a new tab in front, as its link to one does: the page says so, then the tab is
     * there, naming as its opener the tab that was in front, whichever page opened it.
     */
    openFrom: async (from: number, url: string) => {
      const front = [...tabs.values()].find((t) => t.active)?.id ?? from
      for (const listener of attached.has(from) ? hearing : []) {
        listener({ tabId: from }, "Page.windowOpen", { url })
      }
      const tab = create(url, true)
      for (const listener of creating) {
        listener({ ...tab, url: "", openerTabId: front })
      }
      // Its session has followed it by the next turn.
      await Bun.sleep(0)
      return tab.id
    },
    /** The user goes to a tab. */
    show: activate,
    /** Chrome drops a background tab to save memory: another is in its place, with no size. */
    discard: async (id: number) => {
      const { url } = tabOf(id)
      tabs.delete(id)
      attached.delete(id)
      const added = create(url, false, 0).id
      for (const listener of replacing) {
        listener(added, id)
      }
      // Its session has followed it by the next turn.
      await Bun.sleep(0)
    },
    /** The user closes a tab at the Mac's screen: nothing of the agent's hears of it. */
    closeByHand: (id: number) => {
      close(id)
    },
    /** The hands' own tidying, as their alarm runs it, `ms` from now. */
    tidyIn: async (ms: number) => {
      ahead = ms
      await vm.runInContext("out.tidy()", context)
      ahead = 0
    },
  }
}
