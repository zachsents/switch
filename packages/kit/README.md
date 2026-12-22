# switch-ext-kit

The convention for Switch extensions: an extension's tools (MCP tools), events (MCP Events, with an Effect
Schema and a version), widgets (in Jot, drawn natively by every client), its manifest, and serving
it as MCP on stdio. Also the shim that makes a Switchboard appendage an extension.

## Install

```sh
bun add switch-ext-kit effect
```

## What an extension is

One general capability that makes repeated work efficient: not a category (travel, errands), and
not a one-off site script (a one-off is done with the general extensions, such as the browser and email).
How the user likes it used (pay once they've approved) is learned in Switch's brain, never written
into the extension. It has one of two homes:

- **A folder of Switch's `extensions/`**, for an important, general one, with nothing personal in it.
- **A folder in the user's private extensions monorepo**, for a personal one. Names and businesses may be
  there; secrets never are.

## An extension

```ts
import { defineApp, serveStdio, tool } from "switch-ext-kit"
import { Effect, Layer } from "effect"

const app = defineApp({
  name: "hello",
  version: "1",
  tools: [tool("hi", { description: "Says hi.", readOnly: true }, () => Effect.succeed("hi"))],
})

await serveStdio(app, Layer.empty)
```

`serveStdio` ends the process once its host has gone (its stdin closed) and its layer is closed, so
nothing after it runs, and a loop or a request partway through is cut there. What must be done whole
is `Effect.uninterruptible`, which the end waits for. On a Mac an extension goes on through its host's
release swap, its stdin still open.

Its `package.json` carries the manifest:

```json
"extension": {
  "name": "hello",
  "main": "src/main.ts",
  "needs": ["macos"],
  "heartbeat": 300000,
  "connections": [{ "provider": "google", "scopes": ["…"], "multiple": true }],
  "widgets": ["face"]
}
```

`heartbeat` is its promise, in ms: each of its heartbeat events (`<name>.heartbeat`, or
`<name>.<part>.heartbeat` for a part) comes at least that often while it runs, and three missed is
trouble the agent is sent to fix. A sense says in its heartbeat what's wrong now (`facts.failing`,
null when nothing is) and, if it reads a source that moves on without it (messages, mail), how far
behind it is (`facts.behind_ms`: 0 when its last look read everything there was, else how long
since one did), beating at once when what's failing changes and when it falls behind or catches up.
Switch installs no extension without a heartbeat.

`template/` is one to copy: a read-only tool, a tool that emits an event, a widget, the manifest
and the checks (`bun run check`: types, UI copy, lint, format).

An extension that isn't TypeScript gives `command` instead of `main` (its `./` paths from the package's
folder), and `"shim": "switchboard"` if it's a Switchboard appendage.

## Widgets

An extension never suggests or makes a space: spaces are the user's. A widget goes on no board until
the user (or the agent, asked) adds it to a space; until then it's in the space's picker.

A widget's `size` says how it sits in a space's grid, in units (one square cell): its `aspect`
(`square`, `wide`, `tall` or `auto`), a `ratio` a wide or tall one keeps (`16 / 9`), its `min`,
`preferred` and `max` `{ cols, rows }`, whether it `grows` past preferred, and what it is with
nothing to show (`empty`: a single `line`, the default, or `hide`).

### Jot

A widget is written in [Jot](https://github.com/zachsents/jot/blob/main/docs/SPEC.md), a line per element, over its tool's result:

```ts
{
  name: "sales",
  title: "Orders",
  surfaces: ["space"],
  tool: "sales",
  resource: "ui://shop/sales",
  jot: `
meta title:"Orders" size:4x2 min:2x2 refresh:shop.order,*.synced
  segmented #range "Range" week | month =week
stat "Today" @today fmt:usd
bars @days x:day y:total prefix:$ h:[120px]
list @orders
  row
    checkbox ^packed args:id !pack
    text ^customer grow truncate
    text ^total fmt:usd
`,
}
```

- **Data.** `@today` is the field `today` of what `tool` returns, `^customer` one of the row's. It's read
  again whenever an event `refresh` names lands: a type, or `*.<name>` for any extension's
  `<extension>.<name>`.
- **`meta`** (drawn by nothing) says what a space's grid and picker need: `title`, `size`, `min`, `max`
  (columns by rows), `aspect` or `ratio`, `grows`, `empty:hide`, `refresh`. What it says goes before the
  widget's own `title`, `size` and `refresh`. Its controls are the placement's settings: each `#id`
  is passed to the tool as its input.
- **State.** Any other `#id` keeps its last value, the same on every device, for this widget and input.
- **Actions.** `!pack` calls the extension's tool `pack` with `args:` (a list of the row's fields,
  `key=value`, or an object of the data's); the element waits, then shows the tool's error if it
  fails, and the widget is read again. `?pack` runs only once the agent says yes.
- **Switch's own parts**: `status`, `mark`, `timer`, `feed` (a camera, polling a tool), `model` (3D),
  `pick`, `swatch`, `gallery`, `diff`, `widget src:app/name` (another widget), and Jot's charts.
- **Blocks**, for what no part draws: a `canvas` or `logic` in JavaScript, sandboxed, a `shader` in WGSL,
  a `chart` in Vega-Lite. They run in every client, with no network, files or page.

A widget with something wrong isn't drawn from its Jot: the core's log says what, at its line.
Until every client asks for Jot, a widget may carry its older `a2ui` too, and a client that doesn't
draws that one.

## UI copy

`ui-captions [--allow <file>] [path…]`, a bin, fails on UI copy that narrates: a caption, hint or
empty-state line saying what the app does or how it works, first person, a tooltip past one word,
a placeholder past two, or a dimmed state word or age beside a name. It reads TSX (JSX text, copy
attributes, the ink from classes), a widget's `text`/`label` properties in TypeScript, and Swift. Its
allowlist (`ui-captions.allow`: a path, a tab, words from the string) is for real information only,
such as a permission that's off. An extension runs it in its check, as the template does.

## Listening, not polling

A sense listens to its source's own events whenever the source has them: a webhook, a socket, a push
channel, MQTT, a file watch (fs.watch, kqueue), a process's exit, the brain's events (`follow`).

- **Webhooks**: the core gives each extension a public address (`SWITCH_HOOK_URL`, when the core's
  config has `hooks.url`), and hands every post to it to the extension's `webhook` tool (appOnly):
  `{ method, headers, query, body }`, header names lowercased, the body as text. What it answers
  (`{ status, body, headers }`) goes back to the provider. Switch's `packages/hooks` has the helpers
  (`hookUrl`, `webhook`, `signedBy` for an HMAC-SHA256 signature), linked into an extension's src.
- **A clock only where nothing pushes**: a loop that looks again every so often is a gap-filler,
  sparse, jittered and one at a time, against a platform that notices automation most of all.
  `no-poll` (this package's bin, in the template's `check`) fails on a fixed-interval loop
  (setInterval, `Schedule.spaced`, `Effect.forever` around a sleep, a sleep in an unbounded loop, a
  self re-arming setTimeout, Python's `while True: sleep`) unless a comment on its line or right above
  it says why: `gap-filler: <why the source has no events>`, `periodic: <why the work is on a clock>`
  (a heartbeat, a sample), or `timer: <the known moment it sleeps until>`.

## Its state

Its host runs it in a folder of its own, its working directory, and moves that folder with it to
another machine. Everything it keeps goes there:
- **Events it emits** wait in an outbox there (`events.db`, `serveStdio`'s) until the core acknowledges
  each one (`ACK`), and go again on the next `events/stream` of their type: a core restart loses
  none. The core keeps an event once however often it comes, by its id; give one an `id` that's stable
  for what happened when emitting it again could happen.
- **Tool calls made once**: a call whose `_meta` carries `ONCE` (a stable id, as the core gives an
  item's answer) runs once per id, recorded in the same file. The same id again doesn't run it, and
  one cut off as the extension stopped isn't run again, as it may have acted.
- **Its own records** in its log (below).
- **Any other file** written whole with `writeFileAtomic` (to a temp file, then renamed), never in
  place.

The brain's events an extension follows (`switch/follow`, `{ types, after? }`) come as `switch/event`
notifications, each with its `seq`; following again `after` the last one handled misses none.

## Its own log

`Log.layer({ path, events, projections, commands })` keeps an extension's events on its own SQLite file,
with read models over them (`defineCommand`, `on`, `Projection`): `dispatch` a command, `read` the
projections, follow `changes`.

## Models

An extension holds no model keys. `Models.layer` asks the host that runs it, over MCP, which answers
with the user's profile: `decide(input, questions, role?)` picks among choices with
probabilities, `complete(role, system, prompt)` writes text, and `see(model, system, prompt, images)`
writes text about pictures (up to 8 JPEGs or PNGs) on a gateway vision model it names
(`provider/model`), with the gateway's cost. The host declares the `ax.switch/models` client
extension and answers `models/decide`, `models/complete` and `models/see`; without one, each call
fails with `ModelError`.

## Action items

`Asks` (provided by `Models.layer`) puts an item in the user's queue through the host:
`open({ title, body, kind?, options?, drafts?, attachments?, widgets?, space?, answerTo? })` and
`close(id, status)`. `widgets` are its own widgets by name (with `input`), drawn live on the card as
a chat draws them; `option` on one, or on a file, puts it with that option. The host declares `ax.switch/asks` and answers `asks/open` and
`asks/close`. `answerTo` names one of the extension's tools (make it `appOnly`), called once the item
closes with `{ item, status, answer }`.

A sealed ask takes a secret without it entering the brain, a chat or a model's context: make a
one-time key with `sealedKey()` (`switch-ext-kit/sealed`), open the ask with `kind: "sealed"`,
`sealed: { key, use }` and `answerTo`, and keep `secretKey`. The user's client seals what they type
to `key` (HPKE, RFC 9180: X25519, HKDF-SHA256, AES-256-GCM, bound to the item's id and `use`); the
core hands the sealed bytes only to `answerTo`, as `{ item, use, enc, ct }`, and records only that
it was answered. `openSealed(secretKey, item, use, { enc, ct })` gives the secret back.

Switch installs it from a git URL or package name: `extensions_install`, or Extensions in the desktop. A
monorepo folder is installed at a commit from the core machine's `~/.switch/extensions.json`
(`{ "source": "github:<owner>/<repo>#<commit>", "path": "<folder>" }`), packed from that folder. Code
extensions share lives once in the repo, linked from each one's folder: a symlink out of the folder
packs as what it points to at that commit (Switch's vitals widget, `packages/vitals`), so a change
reaches each extension as it's pinned, with no release.

## Progress

A tool tells its caller how it's going with `Progress` (an Effect reference): `yield* (yield*
Progress)("Ringing")`, sent as MCP's `notifications/progress` when the call asked with a
`progressToken`, else nothing.

## The host

`Host` (provided by `Models.layer`) is the rest an extension asks of the core: `call(name, args)`
another extension's tool (named in `reaches.calls`), `accounts(provider)` and `token(provider,
account)` for a connection it needs, `request` for anything else, and `follow(types, handle)` the
brain's events (named in `reaches.follows`): each handled once, in order, resuming after the last
one handled (`follow.json` in its folder) on every new client.

## The agent

`Switch` (provided by `Models.layer`) reaches Switch itself, through a host that declares
`ax.switch/agent`:

- `ask({ key, text, space?, note?, title?, id? }, progress?)` asks the agent: a real turn of
  Switch's (its memory, tools and the space's context) in the extension's own side thread `key` in
  `space` (Home when absent), with `note` beside the user's words. What it says comes back
  (`said`, with the turn's `status`), never in the space's chat; the space's own turns see these
  threads and `history_search` finds them. `progress` hears the words as they stream. The same `id`
  again (after a restart) answers from the turn that took it in. The thread is
  `side:<extension>:<space>:<key>`.
- `steer(thread, text)` puts words into a live session, between its tool calls, or a turn of their
  own: the extension's own side threads, or work its manifest's `reaches.steers` names (`task-*`).
- `read(query)` reads the brain as `brain_query` does, within its reach: the log's events of its own
  and the types it follows, and its own side threads (`from: "work"`).

A reaction to a message (a tapback) is an event with a `sender` whose `data.reaction` is a `Reaction`
(`reactionOf`): the inbox shows it on the message, and nothing sorts, notes or wakes for it. Its
stream isn't under `comms/`, whose every record is a message.

An event of its own named `<name>.wake` (or `<name>.<part>.wake`), with `{ text, space? }`, always
wakes a turn in that space (else Home) with `text`, as the senses wake one: not left to triage.

## Ported appendages

An extension ported from a Switchboard appendage emits what the shim made of its events:
`defineRecord("<extension>.<name>", { kind, stream })` is a version 1 type whose payload is the
record (`kind`, `stream`, `data` and the envelope), and `.record(data, { id, stream, about, refs,
importance, sender, message, eventId, at })` one occurrence, its id the record's own. Its state stays
where it was, `home/` in its folder (the shim's `SB_HOME`).

## Session connections

A session need declares `session: { signIn: "sign_in", status: "connection_status" }`. Both tools take
`{ account? }`. `signIn` prepares the exact browser session and returns `{ view: { app, name, input } }`
for a widget, or `{ url }` for a client link. `status` only reads the real session and returns
`{ accounts: [{ account }] }`, empty when signed out. Switch verifies it before closing connection asks.
Never infer a signed-in account from a checkout that permits guests.
