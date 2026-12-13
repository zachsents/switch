# switch-ext-plain

Plain’s installed native macOS apps as one extension.

A [Switch](https://switch.ax) extension: `src/main.ts` serves each app's own MCP server (`<app> mcp`, which relays to the running app and launches it in the background when a tool needs it) as one, on stdio. Tools carry their app's prefix (`images_crop_to`), events too (`plain.images.data.changed`). The apps are the Rust workspace here (GPUI): `crates/images` on `crates/kit`, `store`, `imaging` and `ai`. `STANDARDS.md` holds the rules they follow.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/plain`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it on a Mac (`macos`).

## Setup

The apps must be installed on that Mac. With Rust, from the extension's folder:

```sh
bun run apps   # cargo xtask install images
```

Each builds a release, packages `<Name>.app` and puts it in `~/Applications` (`PLAIN_APPS` in the extension's environment names another folder). An app that isn't installed is left out. Bundles are signed with the keychain's Developer ID Application identity, else Apple Development, else ad hoc; `PLAIN_SIGNING_IDENTITY` picks one. A real identity keeps the app's permissions across rebuilds.

- **Model keys:** Images (sizes and crops in words) uses the user's own keys, found by the apps themselves: one saved in the login keychain under the service `plain`, else the app's environment, else the login shell (`AI_GATEWAY_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`).
- **Data:** each app's state is in `~/Library/Application Support/plain/<app>/`.

## App registration

Use a lowercase kit id from `SUITE`, the same binary name, and its title-cased bundle name.
The bridge reads xtask’s XML Info.plist at startup, matching both `com.plain.<id>` and the
executable before starting `<id> mcp`. Missing apps are optional. Restart the bridge after install.
The child owns its grants; registration authorizes no new data. Child tools and A2UI actions
use unprefixed names. Resources use `<id>://` and `ui://<id>/widget`.

## Develop

```sh
bun install
bun run check   # TypeScript, lint, format, cargo clippy
bun start       # serves MCP on stdio
```
