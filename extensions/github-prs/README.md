# switch-ext-github-prs

Each one's state and checks, within seconds.

A [Switch](https://switch.ax) extension, built on [switch-ext-kit](../../packages/kit). Its messages carry who sent them, for Switch's inbox and Contacts.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/github-prs`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it
on the first machine with what it needs (`always-on`).

## Setup

Connect any number of GitHub accounts (Connections, or ask Switch's agent to connect GitHub): each is
a token, fine-grained or classic, that reads pull requests and Actions, adds repository webhooks, and
writes pull requests for comment, review and merge. The machine that runs it counts as one more
account, `local`, while it has `gh auth login` or `GH_TOKEN` and no connection is the same login.
Every tool takes an optional `account`, needed only when several could be meant.

## Develop

```sh
bun install
bun run check
bun start   # serves MCP on stdio
```
