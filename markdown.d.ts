// Markdown imported `with { type: "text" }`: its text, built into the core.
declare module "*.md" {
  const text: string
  export default text
}

// A stylesheet imported `with { type: "text" }`, and a font `with { type: "file" }` (its path).
declare module "*.css" {
  const text: string
  export default text
}
declare module "*.woff2" {
  const path: string
  export default path
}

// A shell script imported `with { type: "text" }`: its text, built into the core.
declare module "*.sh" {
  const text: string
  export default text
}

// A wasm module or a script built for a page, imported `with { type: "file" }`: its path, in the core.
declare module "*.txt" {
  const path: string
  export default path
}
declare module "*.wasm" {
  const path: string
  export default path
}
