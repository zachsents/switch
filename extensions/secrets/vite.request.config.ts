// A request's public page (app/request), built to one script and one stylesheet that the extension
// inlines into every page it serves: scripts/request-page.ts runs this and keeps the result in
// src/request-page.json, since the extension's install has no build tools.
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Preact's React, a tenth of React's size: the page is one form, drawn once.
  resolve: {
    alias: {
      react: "preact/compat",
      "react-dom/client": "preact/compat/client",
      "react-dom": "preact/compat",
      "react/jsx-runtime": "preact/jsx-runtime",
    },
  },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  logLevel: "warn",
  build: {
    outDir: ".request-build",
    emptyOutDir: true,
    cssCodeSplit: false,
    minify: true,
    lib: {
      entry: "app/request/main.tsx",
      formats: ["iife"],
      name: "request",
      fileName: () => "page.js",
      cssFileName: "page",
    },
  },
})
