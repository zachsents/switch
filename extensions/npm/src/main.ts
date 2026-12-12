// The extension as a stdio MCP server.
import { serveStdio } from "switch-ext-kit"

import { Npm, npmApp } from "./app.ts"

await serveStdio(npmApp, Npm.layer)
