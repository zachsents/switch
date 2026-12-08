import { defineConfig } from "oxlint"
import core from "ultracite/oxlint/core"
import react from "ultracite/oxlint/react"

export default defineConfig({
  extends: [core, react],
  options: { typeAware: true },
  ignorePatterns: ["**/.hutch/**", "**/dist/**", "**/build/**"],
  rules: {
    // Its errors sit together, one module per concern.
    "max-classes-per-file": "off",
    // TypeScript reports real redeclarations; this flags a schema and its type sharing a name.
    "no-redeclare": "off",
    "eslint/complexity": "off",
    // Slack's calls go one after another on purpose: its rate limits are per method and token.
    "eslint/no-await-in-loop": "off",
  },
})
