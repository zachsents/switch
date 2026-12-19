// The web build's page, and the core's HTTP routes passed on from the same origin (the core sends
// no CORS headers on most of them). `bun web/serve.ts [port] [core]`.
const port = Number(process.argv[2] ?? 8080)
const core = process.argv[3] ?? "http://127.0.0.1:4871"
const root = new URL(".", import.meta.url).pathname
const own = new Set(["/", "/index.html", "/fixture.js"])

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(request) {
    const url = new URL(request.url)
    if (own.has(url.pathname) || url.pathname.startsWith("/pkg/")) {
      const file = Bun.file(root + (url.pathname === "/" ? "index.html" : url.pathname.slice(1)))
      if (await file.exists()) {
        return new Response(file)
      }
      return new Response("Not found", { status: 404 })
    }
    const headers = new Headers(request.headers)
    headers.delete("host")
    try {
      return await fetch(core + url.pathname + url.search, {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
      })
    } catch {
      return new Response("Core unreachable", { status: 502 })
    }
  },
})
console.log(`serving on http://127.0.0.1:${port}, core ${core}`)
