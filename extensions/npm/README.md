# switch-ext-npm

npm signed in from the user's phone: `npm_signin_link` gives a link that stays good; each tap opens a fresh npm web sign-in, and once approved its token goes in this machine's `~/.npmrc`.

A [Switch](https://switch.ax) extension, built on [switch-ext-kit](../../packages/kit).

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/npm`, or add it in the desktop's Extensions view
(⌘K, Extensions).

## Develop

```sh
bun install
bun run check
bun start   # serves MCP on stdio
```
