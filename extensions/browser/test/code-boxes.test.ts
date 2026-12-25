// A code split into boxes is typed with real keys: boxes that take a key by its code dropped the
// ones sent without any (Dec 25: "still reads empty after filling the code", where the same digits
// pressed as keys went in), and a page that sends itself at the last box isn't an empty field.
import { expect, test } from "bun:test"
import path from "node:path"

import type { Json } from "../src/chrome.ts"
import { Tab } from "../src/tab.ts"
import { devtools } from "./browser.ts"

test("boxes that take digits by their key get every one, and send themselves", async () => {
  const page = await devtools(`file://${path.join(import.meta.dir, "fixtures", "code-boxes.html")}`)
  const read = async (expression: string) => {
    const said = await page.send("Runtime.evaluate", { expression, returnByValue: true })
    return Reflect.get(Object(said.result), "value")
  }
  try {
    const hands = {
      cdp: async (method: string, params: Json) => await page.send(method, params),
      press: Tab.prototype.press,
      keystrokes: Tab.prototype.keystrokes,
    }
    await read(`document.querySelector("input").focus()`)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only its keys are used
    await (hands as unknown as Tab).keystrokes("604213")
    expect(await read("document.title")).toBe("sent 604213")
  } finally {
    await page.close()
  }
}, 30_000)
