# switch-ext-apps

The Switch apps as one extension: Notes, People, Reader, Files, Images, Capture and Calendar. The apps themselves are built and released from [zachsents/switch-apps](https://github.com/zachsents/switch-apps); this extension wires the ones installed on a Mac into Switch.

A [Switch](https://switch.ax) extension: `src/main.ts` serves each app's own MCP server (`<app> mcp`, which relays to the running app and launches it in the background when a tool needs it) as one, on stdio. Tools carry their app's prefix (`images_crop_to`), events the extension's and the app's (`apps.images.data.changed`), so every app reaches the brain the same way.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/apps`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it on a Mac (`macos`).

## Setup

Install the apps on that Mac from [switch-apps](https://github.com/zachsents/switch-apps). A release is `/Applications/Switch <Name>.app`; the extension looks there first, then in `~/Applications` (`<Name>.app` too, for a local build). `SWITCH_APPS_DIR` in its environment names another folder instead. An app that isn't installed is left out.

## Develop

```sh
bun install
bun run check   # TypeScript, lint, format, tests
bun start       # serves MCP on stdio
```
