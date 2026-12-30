# switch-ext-browser

This Mac's own browser (Chrome, or another Chromium browser), signed in as the user is there, driven through its Chrome extension and the browser's debugger in background tabs, grouped and collapsed out of the way.

- `run`: a routine web task, step by step by the user's decision model (the profile's `browse` role). It stops before a step that would send, submit, buy, post or delete, unless the user asked for exactly that.
- `act`: exact control. Look, click, type, keys, scroll, screenshots, JavaScript, uploads, dialogs, console, network and tabs. `sign_in` fills a sign-in from a login in the user's vault ([switch-ext-secrets](../secrets); `save_account`, `accounts`), else the browser fills it from its saved passwords. `fill_secret` puts a vault secret (a card's number, an ID number) straight into a field.
- An upload's files (`act`'s `upload`, `run`'s `files`) are paths on this Mac, or `<machine>:<path>` on another one with the macos extension. Their bytes go into the page over the debugger and the files are built there (`src/attach.ts`), so the browser extension needs no access to file URLs, which only the user can allow it.
- `secret`: the vault's secrets `fill_secret` uses: list them, keep a card the browser has saved, forget them.
- The `tab` widget shows the tab held for the user (an approval, a code, a human check), live, and they drive it from there.
- A card in the user's queue whose live view shows a session, or whose Approve acts in one, keeps its tab open until it's answered or closed. A tab closed by hand all the same is a `browser.lost` event (its session, items and url, within a minute): the view opens its page again, and an Approve never acts on that page, whose form is empty now, but goes back to the agent. A page that times out while it waits gives the address that starts it over in the card's `portal` (`url`): the view goes there when nobody has used the tab for 5 minutes, or it closed.
- `preview`: a web page's picture, taken in a headless copy of the browser apart from the user's windows and kept as a blob. The `preview` widget shows it and opens the page on a click; its placement's input is `url`, `every` (5m, 30m or 60m), `width`, and `signed_in` (true: taken in the user's own browser instead, signed in as they are there, in a background tab of its own that's closed once it's taken). It's taken again `every` apart while someone asks for it, each new one a `browser.preview` event the widget refreshes on.
- `browser.page` events say what's in front in the browser, and whether an agent is driving it.
- A Mac that runs out of memory pauses its apps, and with nobody there to resume them they stay paused. A paused browser is resumed, where it was, as it's next asked for anything, and within a minute by the heartbeat (`browser.resumed` events). Paused again within ten minutes, it's left so, and the heartbeat fails with why.
- A background tab the browser dropped to save memory comes back with no size, so its page draws nothing: a session's is replaced by a new one the next time it navigates.

Nothing secret passes through the agent: passwords, card and identity numbers are never typed by it or shown to it.

Ported from Switchboard's browser appendage and its extension.

A [Switch](https://switch.ax) extension, built on [switch-ext-kit](../../packages/kit).

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/browser`, or add it in the desktop's Extensions view
(⌘K, Extensions). It runs on a machine that provides `browser` (`provides` in `~/.switch/config.json`):
the Mac whose browser is signed in to what the user's extensions need, and that nobody's using, since
`sign_in` and `autofill` bring the tab to the front for a few seconds.

## Setup

Once per Mac: add the Switch extension to the browser from the Chrome Web Store (its link is
`STORE_URL` in `src/chrome.ts`, from `extension/ids.json`); the store keeps it up to date. To run
the extension from this folder instead, after the first start writes it to
`~/.switch/browser/extension`: `chrome://extensions`, Developer mode on, Load unpacked, that folder.
That copy reloads itself whenever the files change. The native messaging host answers both ids in
`extension/ids.json`.

`sh scripts/store-zip.sh` makes the Chrome Web Store upload (the extension's files, without the
manifest's `key`, which only fixes the unpacked copy's id).
A change in `extension/` reaches the browsers that have the store's copy only once it's released there:
raise the manifest's `version` with it and upload it. Until then the Mac half runs against the older
copy, so an op that calls something new in the hands says so when it's missing.
Accessibility belongs to the app the host runs under (for `sign_in` and `autofill`). The browser keeps no secrets: the vault seals each one to the browser's key for one fill, once the user has allowed the browser (its code shows in the Secrets app or the queue). The vault's `browser` import took in what the browser kept before.

## Develop

```sh
bun install
bun run check
bun test        # needs Chrome and swiftc
bun start   # serves MCP on stdio
```
