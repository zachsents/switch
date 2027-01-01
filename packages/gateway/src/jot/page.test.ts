// A widget on a published page holds only what a stranger may have: what it shows, never what its presses
// would ask of Switch or a field it doesn't draw, and its page runs nothing but Jot's own scripts.
import { expect, test } from "bun:test"

import { render } from "../pages/render.ts"
import { jotPolicy } from "../pages/serve.ts"
import { jotForPage, jotHtml } from "./page.ts"

const HASH = "a".repeat(64)
const image = (src: string) => `/p/x/blobs/${src.slice(-64)}`
const how = { image, paper: false }
const heldOf = (jot: string, data: Record<string, unknown> = {}, paper = false) =>
  JSON.stringify(jotForPage({ jot, data }, { image, paper }))

const ORDERS = `meta title:"Orders"
  select #shown "Show" All | Late =All
list @orders
  row
    text "{^name}"
    img ^photo alt:"{^name}"
    button "Refund" !refund args:{token:^secret}
    button "Sure?" ?drop
`
const orders = [
  { id: 1, name: "Lamp", photo: `/blobs/sha256:${HASH}?w=2`, secret: "s3cr3t", cost: 4411 },
]

test("a page has what a widget shows, and nothing it only sends", () => {
  const held = heldOf(ORDERS, { orders, other: "unread" })
  expect(held).toContain("Lamp")
  expect(held).toContain(`/p/x/blobs/${HASH}`)
  for (const never of ["s3cr3t", "4411", "unread", "refund", "Refund", "drop", "Sure?"]) {
    expect(held).not.toContain(never)
  }
})

test("what works by itself stays: tabs, sliders, a script's own press", () => {
  const held = heldOf(`tabs
  tab "One"
    slider #n 0..9 =2 "N"
  tab "Two"
    button "Add" inc:#n
    button "Roll" !roll
logic
  \`\`\`js
  on("roll", () => set("n", 5))
  \`\`\`
`)
  for (const there of ["slider", "Add", "Roll", "One", "Two"]) {
    expect(held).toContain(there)
  }
})

test("a camera, a model or another widget is said in its place, and what's over a picture still shows", () => {
  expect(heldOf(`model sha256:${HASH} "Bracket"\n`)).toContain("in the Switch app")
  const over = heldOf(`feed tool:camera args:{printer:"p1"}\n  text "Done 12:28"\n`)
  expect(over).toContain("Done 12:28")
  expect(over).not.toContain("camera")
  const beside = heldOf(
    `status "Alpha" detail:"Done 12:28"\nfeed tool:camera args:{printer:"p1"}\n`,
  )
  expect(beside).toContain("Done 12:28")
  expect(beside).not.toContain("live picture")
  expect(heldOf(`feed tool:camera args:{printer:"p1"}\n`)).toContain("A live picture")
})

test("on paper every tab is open, under its name", () => {
  const paper = heldOf(
    `tabs\n  tab "One"\n    text "first"\n  tab "Two"\n    text "second"\n`,
    {},
    true,
  )
  expect(paper).not.toContain('"type":"tabs"')
  for (const said of ["One", "first", "Two", "second"]) {
    expect(paper).toContain(said)
  }
})

const pageOf = (jot: string, data: Record<string, unknown> = {}) => {
  const drawn = jotHtml({ jot, data }, how)
  const html = render({
    title: "T",
    dated: [],
    link: "https://x/p/1",
    public: false,
    pdf: true,
    image,
    body: { kind: "jot", drawn },
  })
  return { html, drawn, policy: jotPolicy(drawn) }
}
/** Every script a page would run, as its policy names it. */
const hashesIn = (html: string) =>
  [...html.matchAll(/<script>(?<code>[\s\S]*?)<\/script>/gu)].map(
    (m) =>
      `'sha256-${new Bun.CryptoHasher("sha256").update(m.groups?.code ?? "").digest("base64")}'`,
  )

test("its policy runs exactly the scripts it holds, each by its hash", () => {
  const plain = pageOf(`text "hi"\n`)
  const chart = pageOf("bars labels:[a,b] series:[1,2]\n")
  const scripted = pageOf("canvas h:60\n  ```js\n  rect(0, 0, 9, 9)\n  ```\n")
  for (const { html, policy } of [plain, chart, scripted]) {
    const allowed = /script-src (?<list>[^;]*)/u.exec(policy)?.groups?.list?.split(" ") ?? []
    expect(allowed.filter((a) => a.startsWith("'sha256-"))).toEqual(hashesIn(html))
    expect(policy).toContain("default-src 'none'")
    expect(policy).not.toContain("'unsafe-eval'")
    expect(policy).not.toContain("connect-src")
  }
  expect([plain, chart, scripted].map(({ html }) => hashesIn(html).length)).toEqual([1, 2, 1])
  // Only one with a script of its own may start the sandbox.
  expect(plain.policy).not.toContain("worker-src")
  expect(scripted.policy).toContain("'wasm-unsafe-eval'")
})

test("words that read as markup end nothing", () => {
  const { html } = pageOf('text "{@said}"\n', { said: "</script><script>alert(1)</script>" })
  expect(html).not.toContain("<script>alert(1)")
  expect(hashesIn(html)).toHaveLength(1)
})
