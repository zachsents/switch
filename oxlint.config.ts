import { defineConfig } from "oxlint"
import core from "ultracite/oxlint/core"
import react from "ultracite/oxlint/react"

export default defineConfig({
  extends: [core, react],
  options: { typeAware: true },
  ignorePatterns: ["**/.hutch/**", "**/dist/**", "**/build/**", "extensions/**", "packages/kit/**"],
  rules: {
    // Effect's TaggedErrors and Schema classes sit together, one module per concern.
    "max-classes-per-file": "off",
    // It reads `Schema.TaggedError<X>()(...)`, a class factory, as an `Error` thrown without `new`.
    "unicorn/throw-new-error": "off",
    // SDK hooks like MCP's `onclose` are plain properties, not DOM event targets.
    "unicorn/prefer-add-event-listener": "off",
    // TypeScript reports real redeclarations; this flags a schema and its type sharing a name.
    "no-redeclare": "off",
  },
  overrides: [
    {
      // A Worker's postMessage takes a transfer list, not a targetOrigin; the rule can't tell it
      // from window.postMessage, as its docs say.
      files: [
        "packages/brain/src/readers.ts",
        "packages/brain/src/redactor.ts",
        "packages/brain/src/writer.ts",
        "packages/core/src/stalls.ts",
      ],
      rules: { "unicorn/require-post-message-target-origin": "off" },
    },
  ],
})
