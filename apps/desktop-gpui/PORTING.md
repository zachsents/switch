# Desktop in Rust: porting notes

A slice of `apps/desktop` on gpui and UI SDK for gpui (tag v0.1.0, gpui at the rev it pins). It
reads the core the way the desktop does: this Mac's `~/.switch/config.json` core, the desktop's
credential (its file, then the Keychain; pairs if neither works), the snapshot, then live events on
the sync socket with `?since=`, older pages on request. It writes nothing but `message.post`.

Run: `sh scripts/bundle.sh && open "build/Switch GPUI.app"`.

## In the slice

- The rail: the spaces inside (banners or rows, as `pref space.inside` says), Needs you, Running,
  each space's marks counting the spaces under it.
- The band: ‹ ›, the stations above, the page's ring and name; "Can't reach the brain" when down.
- A space's chat: bubbles in runs with tails, the time over a gap, Markdown, blips, pictures and
  file cards (a click saves to Downloads and opens), mentions, Edited, More, pending and Not sent,
  typing while the space's turn answers. gpui's list, virtualized, following the tail, Latest ↓,
  older pages at the top. Each chat is made once and kept, so going back is instant.
- The box: UI SDK's Textarea; Enter sends; the saved draft goes in once, as the box is first drawn.
- A task opened from Running: its transcript, "N steps" folds (UI SDK's Collapsible), the live step.
- Its right side (`feed.rs`): its feed of updates (the agent's `update`, `thread.posted`), from the
  first transcript page's `posts` and live, newest first; the band's Updates key sets
  `thread.updates`. Folds away under 1000 px.
- Theme from `pref theme` (background, three lines, inks worked out from the background, text size).
- Keys: ⌘[ ⌘] back and forward, Esc up a space, / to the box.

## Left for the full port


## The chat (agent 1)

- Selection (`select.rs`): gpui draws text with no selection of its own, so each run of words is a
  `SelText` (gpui's `StyledText`, laid out once) that notes where it was drawn and paints its part of
  the selection under its glyphs. A drag selects across bubbles (and scrolls the column past its
  edges), a double-click a word, a triple-click a paragraph, ⇧ extends, ⌘C copies (runs of one line
  a line apart, lines a paragraph apart). A run never drawn (scrolled past too fast) isn't copied.
- The words bar and tapbacks are one menu (`tapback.rs`), floated with gpui's `anchored`, over the
  bubble or the words' first line, under them when there's no room above.
- More shows for a reply's detail and for agent words past 24 lines. The TS writes `more ?? clamped`,
  where `more` is never null, so it never shows More for a clamped reply alone; its comment says it
  should, so this does.
- 3D models are drawn natively (`model3d.rs`, wgpu, one device): 60 fps on the mini with a 1M-triangle
  STL at 640 × 480, 2–6 ms of main-thread time a frame. 3MF colour groups keep their colours.
- Video and sound play natively (`media.rs`): AVPlayer, its frames on gpui's surface (BT.601), the
  tile painting its own rounded frame; sound has the widgets' transport, 320 wide.
- Inline code has no "Copy" tip and keeps the words' size: gpui sets a tooltip on an element, not on
  part of a run of text, and one size per run of text (the desktop's code is 0.9 em). It copies on a
  click with the copy cursor, as there.
- Raw HTML in a reply is read as the desktop's Streamdown reads it: rehype-sanitize's GitHub schema
  (ammonia, with `tel:`, `switchboard:` and `switch:` besides), so an unknown tag like `<printer>`
  in prose goes and its words stay, as there. Mermaid fences stay code, also as there. Math is
  drawn, past the Electrobun app (which leaves it text): `$…$` in the words and `$$…$$` on its own,
  found as pages and the iPhone find it (`math.rs`, against packages/gateway/src/math/cases.json),
  laid out by RaTeX and drawn through gpui's SVG renderer in the words' ink; a formula in the
  words stands on their baseline over narrow no-break spaces as wide as it, and copies as its TeX.

- Keys (audit round 2): a key typed outside a field goes to the box only as one printable character
  (Enter, Tab and a focused button's Space are the button's, pressed on the key's release as
  gpui's keyboard click does). Tab reaches what the desktop's does in a chat: reply insets, clamped
  words, files, pictures, code blocks, details, tapbacks, Latest, Cancel; a bubble's bar shows with a
  key in it focused (`focus-within`), as there, so a bubble with none has no Copy on Tab. Links in
  words aren't Tab stops: they're runs of one `StyledText`, and gpui gives focus to elements only.
- ⌘R (Quick Reply) numbers the last nine messages on screen, 1 the newest, beside each bubble's
  first line in the keys' look. The next key decides, ahead of every binding (a keystroke
  interceptor): its digit, ⌘ still held or not, replies to that one whole, as R on a message picked;
  any other key, a press or a scroll puts them away, and Esc gives the keys back where they were.
  Rename moved to ⇧⌘R for it.
- Citation chips keep the words' size (the desktop's are 12 px): gpui sets one size per run of text.
- Remend (`smooth.rs`) closes what's open in a reply's last paragraph (code fences anywhere); the
  desktop's remend 1.5 reads CommonMark delimiter runs, which this approximates by counting.
- Footnotes are laid out as remark-gfm's (numbers in the order first referred to, the notes an
  ordered list at the end with ↩), from pulldown-cmark's events.
- A 3D model's click doesn't open Preview and its drag turns it, as `model.tsx` has it (no click
  handler there; the file line under it opens the file).
- "Moved" lines: nothing to port; main dropped them (`d055b96`), and this draws none either.

## The parity ledger

Every file under `apps/desktop/src`, its agent (1 chat and box, 2 asks, widgets, pages and web
content, 3 shell, navigation and settings, 4 platform and packaging, 5 data layer), its Rust module,
and where it stands: done, partial, open (not started), or not ported (with why). Agent 5 keeps it
current from the commits on `gpui-desktop` and each area's own table; an area's table has the
detail.

| TS file (`apps/desktop/src/`) | Agent | Rust module | Status |
|---|---|---|---|
| `bun/auth.ts` | 4 | `auth.rs`, `net.rs` | done: the Keychain item the desktop keeps (asked with no prompt), else the desktop's file; mint on loopback, else pair; one refused is dropped and paired again as the socket dials (revoking closes the socket) |
| `bun/dictation.ts` | 4 | `platform/dictation.rs` | done |
| `bun/extension.ts` | 4 | `platform/extension.rs`, `platform/snapshot.rs`, `platform/notify.rs`, `base/src/notify.rs` | done: rmcp over the socket, the token in a header; a notification's click opens its space directly |
| `bun/files.test.ts` | 4 |  | not ported: a test (no tests) |
| `bun/files.ts` | 4 | `platform/files.rs`, `platform/quicklook.rs` | done |
| `bun/frame.ts` | 4 | `platform/windows.rs` | done: frames on a display, at least 200 a side; the full-screen-video workaround is Electrobun's own and not needed |
| `bun/index.ts` | 4 | `platform/lifecycle.rs`, `main.rs` | done |
| `bun/local.ts` | 3 | `local.rs` | done |
| `bun/menu.ts` | 3 | `menu.rs`, `base/src/native_menu.rs` | done |
| `bun/mesh.ts` | 4 | `platform/mesh.rs` | done |
| `bun/native.ts` | 4 | `platform/helpers.rs` | done |
| `bun/oauth-relay.ts` | 4 | `platform/oauth.rs` | done (tiny_http loopback) |
| `bun/reading.ts` | 4 | `platform/windows.rs`, `reading.rs` (its page) | done for the reading window; Settings, a widget's and an ask's windows are their pages' (the spare window kept ready isn't needed: gpui draws a window whole on its first frame) |
| `bun/still.ts` | 4 | `platform/appkit.rs` (`still`), `platform/lifecycle.rs` (`still_all`) | done: every window; see-through until drawn isn't needed |
| `bun/timing.ts` | 4 | `platform/timing.rs` | done: shown and painted are the first frame |
| `bun/update.ts` | 4 | `platform/update.rs` | done: its own feed (scripts/ship.sh), the same rules; Settings' version and Update now |
| `bun/watch.ts` | 4 | `platform/watch.rs` | done: the main thread's beat stands in for the view's |
| `bun/window-state.ts` | 4 | `local.rs`, `platform/update.rs`, `platform/files.rs`, `look.rs` | done: every window reads the same entities and globals |
| `mainview/app.tsx` | 3 | `app.rs`, `shell.rs` | done |
| `mainview/brain/accounts.ts` | 5 | `queries.rs` (accounts), `mutations.rs` (`account_request`) | done |
| `mainview/brain/adapter.ts` | 5 | `brain.rs`, `items.rs` (items, placements), `derive.rs` (`live_step`) | done |
| `mainview/brain/auth.ts` | 5 | `net.rs` (`auth`, `core`, `core_url`, `portal_url`), `auth.rs` | done |
| `mainview/brain/client.ts` | 5 | `model.rs`, `net.rs` | done |
| `mainview/brain/connection.ts` | 5 | `net.rs` | done; one window per process, so another window's keeps (`OTHERS_AFTER`) and a core change mid-run don't arise; a refused credential pairs again |
| `mainview/brain/derive.ts` | 5 | `derive.rs` | done |
| `mainview/brain/files.ts` | 5 | `files.rs`, `mutations.rs` (`choose`, uploads) | done |
| `mainview/brain/find.ts` | 5 | `queries.rs` (`find`, `find_in`) | done |
| `mainview/brain/forms.ts` | 5 | `mutations.rs` (`can_post`, `has_words`) | done |
| `mainview/brain/history.ts` | 5 | `brain.rs` (chats, transcripts) | done |
| `mainview/brain/item-mutations.ts` | 5 | `mutations.rs` | done |
| `mainview/brain/items.ts` | 2 | `items.rs` | done |
| `mainview/brain/json.ts` | 5 | `json.rs` | done |
| `mainview/brain/models.ts` | 5 | `queries.rs` (`models`), `mutations.rs` (profiles) | done |
| `mainview/brain/mutations.ts` | 5 | `model.rs`, `mutations.rs` | done |
| `mainview/brain/outbox-files.ts` | 5 | `outbox.rs` (files beside the document) | done |
| `mainview/brain/outbox.ts` | 5 | `outbox.rs` | done; kept in a file per core instead of localStorage (no older-build list to read) |
| `mainview/brain/pages.ts` | 5 | `model.rs` (`want_chat`, `older_chat`, `want_thread`, `older_thread`) | done |
| `mainview/brain/providers.ts` | 5 | `queries.rs` (`registry`), `mutations.rs` (`add_provider`, `add_account`) | done |
| `mainview/brain/step.ts` | 5 | `steps.rs` | done |
| `mainview/brain/store.ts` | 5 | `brain.rs` | done |
| `mainview/brain/system.ts` | 5 | `queries.rs` (`memories`, `system`) | done |
| `mainview/brain/use-brain.ts` | 5 | `model.rs` (`model(cx)`, observed) | done |
| `mainview/brain/use-chat.ts` | 5 | `model.rs` (`reach_chat`), `derive.rs` (`chat`) | done |
| `mainview/brain/use-transcript.ts` | 5 | `brain.rs` (`transcript`), `model.rs` (`retry_thread`) | done |
| `mainview/dictation/dictation.ts` | 4 | `platform/dictation.rs` | done |
| `mainview/dictation/words.ts` | 4 | `platform/words.rs` | done: UTF-8 offsets, as the text field's |
| `mainview/drive.ts` | 4 | | not ported: nothing calls `window.switchDrive` (the journey scripts drive by points, keys and menus); `shot.rs` opens pages by id for looking without a screen |
| `mainview/index.css` | 3 | `look.rs`, `kit.rs`, `marks.rs`, `select.rs`, `chat.rs`, `widgets/column.rs` | done: tokens, type, lines and rows, the runner, selectable words, typing, the widget column's spacing |
| `mainview/index.html` | 4 | `main.rs` | done: one native window |
| `mainview/main.tsx` | 3 | `main.rs`, `theme.rs`, `queries.rs`, `asks/window.rs`, `widgets/window.rs` | done: the theme on the first frame; the windows of one thing are native windows; Temporal and React's root have no counterpart |
| `mainview/query.ts` | 5 | `queries.rs` (defaults: 30 s fresh, one retry) | done |
| `mainview/ui/action-error.tsx` | 2 | `settings/parts.rs` (`action_error`) | done: `role=alert` (VoiceOver reaches it by its words) |
| `mainview/ui/activity-row.tsx` | 3 | `rail.rs` (`activity_row`) | done |
| `mainview/ui/ask-answer.tsx` | 2 | `asks/card.rs` | done: a field's hairline ink3 while it has the keyboard (a draft's box while its field does), the whole box the click, a draft's label too; an option's files by its index as a number (`===`), each files row its own sideways scroll; errors are alerts, read out as they show |
| `mainview/ui/ask-card.tsx` | 2 | `asks/card.rs` | done: the age again every 30 s (`useNow`); title and words selectable as one, the words in ink2; what's held and the brain's reason for refusing it are the card's own; new here: an item's `command` shows as code under its words, and Open in Ghostty ⌘O (Open in Terminal where Ghostty isn't installed) opens it typed, waiting for ↵, through this Mac's ghostty extension, else Terminal from the app (`asks/terminal.rs`), its folder as a `cd` line in the code |
| `mainview/ui/ask-decided.tsx` | 2 | `asks/card.rs` | done |
| `mainview/ui/ask-ending.tsx` | 2 | `asks/card.rs`, `asks/chat.rs` | done |
| `mainview/ui/ask-files.tsx` | 2 | `asks/files.rs` | done |
| `mainview/ui/ask-in-chat.tsx` | 2 | `asks/chat.rs`, `chat.rs` | done: a closed ask's line is a key; an ask that closes or leaves the chat drops its card, so open again it's a fresh one, its closed line drawn or not |
| `mainview/ui/ask-outcome.ts` | 2 | `items.rs` (`ending_of`, `detail_of`, `recipient_of`) | done |
| `mainview/ui/ask-portal.tsx` | 2 | `asks/portal.rs`, `base/src/webview.rs` | done: none in a quiet copy (its page would act on the remote Mac with the credential); the live screen streams only while drawn (let go two seconds off screen), and goes with its card (closed, gone from the chat, its space left); the picture is a key; the controller lies over the whole window as a dialog, the page takes keys, wheel and pointer; Esc in the live screen is the remote Mac's (the page has the keys, as the desktop's frame does); the controller's own Esc, with the window's keys, closes it and nothing else (not the ask's window, not up a space), the keyboard back on the picture, as when it ends |
| `mainview/ui/ask-reply.tsx` | 2 | `asks/card.rs` | done: closed (or sent), the reply goes with its words and error, a fresh one when it opens again; opened, the field has the keys (its `autoFocus`); Reply says it's pressed |
| `mainview/ui/ask-sealed.tsx` | 2 | `asks/card.rs`, `mutations.rs` (`answer_sealed`) | done: label and placeholder `sealed.use` as it is, else "Secret" |
| `mainview/ui/attached.tsx` | 1 | `attached.rs`, `gallery.rs` | done: pictures, videos and models as one gallery, a row that scrolls sideways (count under it when it holds more than it shows) or a slider, a lone picture, sound, 3D files, a file line that turns while it opens; a picture's or video's click opens it full screen (`viewer.rs`: zoom, pan, ←/→ through the message's); Open, Quick Look, the file menu (platform/files.rs). Its overlay scrollbar isn't drawn: the row scrolls by trackpad and wheel |
| `mainview/ui/band.tsx` | 3 | `band.rs` | done |
| `mainview/ui/blip.tsx` | 1 | `quiet.rs` | done |
| `mainview/ui/boundary.tsx` | 4 | `boundary.rs` | done: the band, a space's rail and chat, a thread, the palette, each widget, a widget's window and Settings each build inside one; a panic while one builds shows "Can't show this" and Retry there, and is an error report (`client.crashed`); a panic while gpui lays out or paints is past every section, a crash |
| `mainview/ui/box.tsx` | 1 | `chatbox.rs` | done: Enter and ⇧Enter, "/" and typing or ⌘V from anywhere, ↑ to edit the last message, Esc, Editing and Cancel, the error and dictation rows, reply rows, chips uploading at once (the outbox), files dropped on the chat or pasted, the mic and its meter, ✓ and ×, the "/" keycap in the placeholder, the column width past 768 px |
| `mainview/ui/chat-asks.ts` | 2 | `asks/chat.rs` (used by `chat.rs`) | done |
| `mainview/ui/chat.tsx` | 1 | `chat.rs`, `said.rs` | done |
| `mainview/ui/chip.tsx` | 1 | `chatbox.rs` | done |
| `mainview/ui/cite.tsx` | 1 | `markdown.rs` | done: a citation is a chip-colored run in the words (gpui lays out text runs, not boxes, inline) |
| `mainview/ui/code.tsx` | 1 | `markdown.rs` | done |
| `mainview/ui/connection-actions.tsx` | 3 | `settings/connection_actions.rs` (`connection_actions`) | done: the ask card draws it beside its buttons |
| `mainview/ui/connection-verify.tsx` | 3 | `settings/connection_actions.rs` | done: "Not signed in" an alert too |
| `mainview/ui/connections-page.tsx` | 3 | `settings/connections.rs` | done |
| `mainview/ui/connections.ts` | 3 | `settings/connection_actions.rs` (`connect`, `run_action`, `cancel_connection`), `mutations.rs`, `queries.rs` (needs), `platform/oauth.rs` | done: a returned view opens `widgets/window.rs`, an item dispatches `OpenItem` |
| `mainview/ui/devices-section.tsx` | 3 | `settings/devices.rs` | done |
| `mainview/ui/devices.ts` | 3 | `mutations.rs` | done |
| `mainview/ui/emoji-find.ts` | 1 | `tapback.rs`, `emoji.json` | done: emojibase 18's en data, kept as its table (emoji, name, keywords, order) |
| `mainview/ui/emoji-search.tsx` | 1 | `tapback.rs` | done |
| `mainview/ui/extension-add.tsx` | 3 | `settings/extensions.rs` | done |
| `mainview/ui/extensions-page.tsx` | 3 | `settings/extensions.rs` | done |
| `mainview/ui/extensions.ts` | 3 | `mutations.rs` | done |
| `mainview/ui/find-bar.tsx` | 3 | `find.rs`, `chat.rs` (reveals `find::target`) | done |
| `mainview/ui/follow-end.ts` | 1 | `chat.rs`, `thread.rs` | done |
| `mainview/ui/gallery.tsx` | 3 |  | not ported: the web look's dev-only page (`#gallery`); the Rust app's frames are looked at with `--features shot` |
| `mainview/ui/history-keys.tsx` | 3 | `band.rs` | done |
| `mainview/ui/inline-image.tsx` | 1 | `markdown.rs` | done |
| `mainview/ui/item-held.ts` | 2 | `asks/window.rs` | done |
| `mainview/ui/item-window.tsx` | 2 | `asks/window.rs`, `asks/mod.rs` | done: 640×480 at the centre, on screen, unseen (no frames come to a window off screen), and seen once the card is drawn and the window fits it, from one click (at most 720, its bottom edge kept, as bun/reading.ts's `fit`); titled with the ask; not opened on an ask the brain, caught up, doesn't hold; Esc closes it wherever the keyboard was; AppKit's keys follow gpui's focus, as the main window's do, so a live view's page in the card never leaves them on the window (`scripts/check-ask-reply.sh` types into Reply in a quiet copy, a stand-in page for the live view) |
| `mainview/ui/kit/button.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/kit/confirm.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/kit/float.ts` | 3 | `kit.rs` | done |
| `mainview/ui/kit/pick.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/kit/segmented.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/kit/select.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/kit/window.ts` | 3 | `kit.rs` | done |
| `mainview/ui/link.tsx` | 1 | `markdown.rs`, `chat.rs` (`on_link`) | done |
| `mainview/ui/links.ts` | 3 | `links.rs` | done |
| `mainview/ui/look.ts` | 3 | `derive.rs` (stations) | done |
| `mainview/ui/markdown.tsx` | 1 | `markdown.rs` | done: Streamdown's reading (CommonMark, GitHub's tables, strikethrough, task lists, bare addresses), raw HTML through rehype-sanitize's GitHub schema (ammonia, read back with scraper; ids made links before it; tables as wide as their words with spans and alignment; GitHub's footnotes; a picture with no address its words; `details` open and shut, `kbd`/`samp` in mono, `sup`/`sub` as their Unicode forms where there are any), record links, pictures, margins collapsing as a page's. Math and mermaid stay their text, as in the desktop: Streamdown 2.8 draws them only with its math and mermaid plugins, which `markdown.tsx` doesn't pass |
| `mainview/ui/marks.tsx` | 3, 1 | `marks.rs`, `chat_marks.rs` (NotDelivered, Spin, Copy, the tapbacks', mic's) | done |
| `mainview/ui/memory-item.tsx` | 3 | `settings/memory.rs` | done |
| `mainview/ui/memory-page.tsx` | 3 | `settings/memory.rs` | done |
| `mainview/ui/mic.tsx` | 1 | `chatbox.rs` (keys), platform/dictation.rs (engine) | done |
| `mainview/ui/model.tsx` | 1 | `model3d.rs` | done natively: wgpu, one device for every model, 60 fps on the mini at 1M triangles (2–6 ms a frame); 3MF read with zip and quick-xml |
| `mainview/ui/nav.ts` | 3 | `nav.rs` | done |
| `mainview/ui/needs-you.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/notify-prefs.ts` | 3 | `settings/notifications.rs` | done |
| `mainview/ui/pairing.tsx` | 3 | `app.rs` | done; no letter-spacing in gpui |
| `mainview/ui/palette-choices.tsx` | 3 | `palette.rs` | done |
| `mainview/ui/palette.tsx` | 3 | `palette.rs` | done |
| `mainview/ui/pane-scroll.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/parts.tsx` | 3 | `kit.rs`, `band.rs` | done |
| `mainview/ui/picture-row.tsx` | 1 | `gallery.rs` | done |
| `mainview/ui/qr.tsx` | 3 | `settings/qr.rs` (qrcode crate, drawn as quads) | done |
| `mainview/ui/query-devtools.tsx` | 5 |  | not ported: TanStack's devtools, a dev build's |
| `mainview/ui/quiet-line.tsx` | 1 | `quiet.rs` | done |
| `mainview/ui/rail-section.tsx` | 3 | `rail.rs` | done; no letter-spacing in gpui (the headings' 0.06em) |
| `mainview/ui/rail.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/reading-page.tsx` | 1 | `reading.rs` | done |
| `mainview/ui/rename-field.tsx` | 3 | `band.rs` | done |
| `mainview/ui/reply-rows.tsx` | 1 | `chatbox.rs` | done |
| `mainview/ui/replying.ts` | 1 | `replying.rs` | done |
| `mainview/ui/reports.ts` | 4 | `platform/watch.rs` | done |
| `mainview/ui/running-section.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/runs.ts` | 1 | `chat.rs` | done |
| `mainview/ui/said-bar.tsx` | 1 | `said.rs`, `tapback.rs` | done |
| `mainview/ui/said-replies.tsx` | 1 | `said.rs`, `select.rs` (`find`) | done |
| `mainview/ui/scroll.tsx` | 1 | `chat.rs`, `thread.rs` | done: gpui's list, bottom-aligned, following the tail; Latest; older pages at the top; a line brought into view, centred; the overlay thumb under the pointer |
| `mainview/ui/scrollbar.tsx` | 1 | `follow.rs` | done: the chat's, a task's and the reading window's thumb, 2 px in; a picture row has none |
| `mainview/ui/settings/account-completion.tsx` | 3 | `settings/providers.rs` (`completion`) | done |
| `mainview/ui/settings/account-row.tsx` | 3 | `settings/providers.rs` (`account_row`) | done |
| `mainview/ui/settings/accounts.ts` | 3 | `settings/accounts.rs` | done |
| `mainview/ui/settings/color-field.tsx` | 3 | `base/src/color_panel.rs` | done |
| `mainview/ui/settings/devices.tsx` | 3 | `settings/devices.rs` | done |
| `mainview/ui/settings/general.tsx` | 3 | `settings/general.rs` | done |
| `mainview/ui/settings/notifications.tsx` | 3 | `settings/notifications.rs` | done |
| `mainview/ui/settings/profile-form.tsx` | 3 | `settings/profiles.rs` (`profile_form`) | done |
| `mainview/ui/settings/profile-section.tsx` | 3 | `settings/profiles.rs` (`profile_section`) | done |
| `mainview/ui/settings/profiles.tsx` | 3 | `settings/profiles.rs` | done |
| `mainview/ui/settings/provider-add.tsx` | 3 | `settings/providers.rs` (`provider_add`) | done |
| `mainview/ui/settings/provider-cli.tsx` | 3 | `settings/providers.rs` (`provider_cli`) | done |
| `mainview/ui/settings/provider-models.tsx` | 3 | `settings/providers.rs` (`provider_models`) | done; the model names aren't selectable (gpui text has no selection) |
| `mainview/ui/settings/provider-section.tsx` | 3 | `settings/providers.rs` (`provider_section`) | done |
| `mainview/ui/settings/provider-sign-in.tsx` | 3 | `settings/providers.rs` (`sign_in`) | done |
| `mainview/ui/settings/providers.tsx` | 3 | `settings/providers.rs` | done |
| `mainview/ui/settings/role-choice.tsx` | 3 | `settings/profiles.rs` (`role_choice`) | done |
| `mainview/ui/settings/role-choices.ts` | 3 | `settings/role_choices.rs` | done |
| `mainview/ui/settings/setting.tsx` | 3 | `kit.rs` | done |
| `mainview/ui/settings/settings-window.tsx` | 3 | `settings/mod.rs` | done |
| `mainview/ui/settings/spaces.tsx` | 3 | `settings/spaces.rs` | done |
| `mainview/ui/settings/standing-mark.tsx` | 3 | `settings/providers.rs` (`standing_mark`), `marks.rs` (`warn`) | done |
| `mainview/ui/settings/theme-section.tsx` | 3 | `settings/theme.rs` | done |
| `mainview/ui/settings/use-account-action.ts` | 3 | `settings/act.rs` | done; settles when the route answers, as the accounts' re-read starts (`queries::invalidate` gives nothing to wait on) |
| `mainview/ui/settings/use-providers.ts` | 3 | `settings/accounts.rs` (`sections`) | done |
| `mainview/ui/shortcuts-sheet.tsx` | 3 | `shortcuts.rs` | done |
| `mainview/ui/smooth.ts` | 1 | `smooth.rs` | done |
| `mainview/ui/space-banner.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/space-chat.tsx` | 1 | `chat.rs` | done |
| `mainview/ui/space-line.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/space-page.tsx` | 3 | `app.rs` | done |
| `mainview/ui/space-view.ts` | 3 | `spaces.rs` | done |
| `mainview/ui/spaces-section.tsx` | 3 | `rail.rs` | done |
| `mainview/ui/spaces.ts` | 3 | `spaces.rs` | done |
| `mainview/ui/step-icons.tsx` | 1 | `step_icons.rs`, `marks.rs` | done |
| `mainview/ui/steps.tsx` | 1 | `thread.rs` | done |
| `mainview/ui/system-page.tsx` | 3 | `settings/system.rs` | done |
| `mainview/ui/tapback.tsx` | 1 | `tapback.rs` | done |
| `mainview/ui/theme.ts` | 3 | `theme.rs`, `look.rs` | done |
| `mainview/ui/thread.tsx` | 1 | `thread.rs` | done |
| `mainview/ui/time.ts` | 1 | `time.rs` | done |
| `mainview/ui/timeline-position.ts` | 1 | `chat.rs` | done: each chat's view is kept, so its place is kept with it |
| `mainview/ui/timeline-viewport.ts` | 1 | `chat.rs` | done: the wheel, a drag and the scroll keys (PageUp, PageDown, Home, End, arrows, Space) outside a field |
| `mainview/ui/use-box-draft.ts` | 1 | `chatbox.rs` over `outbox.rs` | done |
| `mainview/ui/use-bubble.ts` | 1 | `said.rs`, `select.rs` | done |
| `mainview/ui/use-commands.ts` | 3 | `commands.rs` | done |
| `mainview/ui/use-copy.ts` | 1 | `said.rs`, `markdown.rs` | done |
| `mainview/ui/use-draft-edits.ts` | 2 | `asks/card.rs`, `mutations.rs` (`keep_edit`, `kept_edit`, `edit_item`, `item_drafts`) | done |
| `mainview/ui/use-find-in.ts` | 3 | `find.rs` | done |
| `mainview/ui/use-held.ts` | 2 | `asks/card.rs`, `mutations.rs` (`hold`, `unhold`, `done`) | done |
| `mainview/ui/use-history-input.ts` | 3 | `app.rs` | done |
| `mainview/ui/use-menu.ts` | 3 | `menu.rs`, `spaces.rs`, `settings/mod.rs`, `links.rs` | done |
| `mainview/ui/use-now.ts` | 1 | `chat.rs` | done: the chat draws again on the beat |
| `mainview/ui/use-overflow.ts` | 1 | `attached.rs` (a row's scroll handle) | done |
| `mainview/ui/use-painted.ts` | 4 | `platform/timing.rs` | done: every window of one thing (an ask's, a reply's, a widget's, Settings) logs `open <kind>: shown N ms, painted N ms` at its first frame, which gpui draws whole, so it's seen and painted at once |
| `mainview/ui/use-read.ts` | 1 | `chat.rs` (`mark_read`) | done |
| `mainview/ui/use-shortcuts.ts` | 3 | `commands.rs`, `app.rs` | done |
| `mainview/ui/use-shown-page.ts` | 4 | `app.rs` | not needed: gpui's list lays out in the frame it's drawn, so a first open isn't blank |
| `mainview/ui/use-theme-sync.ts` | 3 | `theme.rs` | done |
| `mainview/ui/use-timeline-follow.ts` | 1 | `chat.rs` | done |
| `mainview/ui/use-track.ts` | 3 | `track.rs` | done |
| `mainview/ui/video-tile.tsx` | 1 | `media.rs` | done natively: AVPlayer's frames drawn with gpui's surface; one plays at a time; a click opens it full screen, playing, in `viewer.rs` |
| `mainview/ui/widget-cell.tsx` | 2 | `widgets/column.rs`, `widgets/render.rs` (`nothing`) | done: a cell with nothing to show (no words but headings' and captions', no picture, frame or glyph: an empty Row, an Entry, a Divider, an Image with no address it would show, a Feed with no frame yet) is drawn out of view, so a feed in it keeps asking for frames |
| `mainview/ui/widget-column.tsx` | 2 | `widgets/column.rs` | done |
| `mainview/ui/widget-window.tsx` | 2 | `widgets/window.rs` | done: a failed load is the boundary's fallback (`boundary::failed_read`), reported once, Retry asking again |
| `mainview/ui/window-page.tsx` | 2 | `asks/window.rs`, `widgets/window.rs`, `settings/mod.rs`, `platform/windows.rs` | done: each window of one thing is a native window |
| `mainview/ui/words-bar.tsx` | 1 | `tapback.rs`, `chat.rs`, `select.rs` | done |
| `mainview/ui/work-row.tsx` | 3 | `rail.rs` | done |
| `mainview/widgets/along.ts` | 2 | `widgets/house/playing.rs` | done |
| `mainview/widgets/basic/audio-player.tsx` | 2 | `widgets/basic/playback.rs` (a WebKit `<audio>` driven by the gpui transport) | done |
| `mainview/widgets/basic/button.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/card.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/catalog.ts` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/check-box.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/choice-picker.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/column.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/date-time-input.tsx` | 2 | `widgets/basic/controls.rs` | done: UI SDK's DatePicker (its words mm/dd/yyyy, typed or picked from Calendar floating under them, opened by a press or ⌥↓, Calendar's keys, `min` and `max`) and TimeInput (hours, minutes, AM/PM, typed or stepped); writes ISO 8601 keeping the other half as A2UI's own does, a cleared half as `date-time-input.tsx` writes it; `min` and `max` as the model says now; a press on its label focuses its first field |
| `mainview/widgets/basic/divider.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/each.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/flex.ts` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/gallery.tsx` | 2 | `widgets/basic/gallery.rs` (`--features shot`, `SWITCH_GPUI_PAGES=parts`) | partial: fixtures for what a cell hides, createSurface's own components and data, Pick, Check, a Row with a url and a note, Gallery, the controls, Modal, actions and checks, and the dates; driven by `SWITCH_GPUI_STEPS` (`click:x,y`, `hover:x,y`, `key:tab`, `type:words`, `wait:ms`, `shot:name`, `log` each fixture's data, `a11y` then `ax:name` the accessibility tree as JSON); the gallery's own fixtures aren't all ported |
| `mainview/widgets/basic/glyph.tsx` | 2 | `widgets/basic/icons.rs`, `marks.rs` (`icon/`, `path24/`) | done |
| `mainview/widgets/basic/held.ts` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/icon.tsx` | 2 | `widgets/basic/layout.rs`, `icons.rs` | done |
| `mainview/widgets/basic/icons.ts` | 2 | `widgets/basic/icons.rs` | done |
| `mainview/widgets/basic/image.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/in-key.ts` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/list.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/modal.tsx` | 2 | `widgets/basic/layout.rs` (UI SDK's Dialog) | done: the trigger a button named by its words, Tab kept inside while open, focus back on the trigger, Esc, a press outside or ✕ |
| `mainview/widgets/basic/problems.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/row.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/slider.tsx` | 2 | `widgets/basic/controls.rs` | done: a whole value written as one (2, not 2.0) |
| `mainview/widgets/basic/tabs.tsx` | 2 | `widgets/basic/layout.rs` | done: the Segmented drawn here as Base UI's ToggleGroup: a group named Tabs, each title a toggle pressed while chosen, one Tab stop, the arrows along |
| `mainview/widgets/basic/text-field.tsx` | 2 | `widgets/basic/` | done |
| `mainview/widgets/basic/text.tsx` | 2 | `widgets/basic/text.rs`, `markdown.rs` (the chat's Markdown, `cell`) | done: the chat's renderer as Streamdown with the house's components is, in the cell's layout text.tsx gives it (headings a line, semibold; paragraphs, lists, quotes and code inset; rules a line-2); a caption a line in ink3 |
| `mainview/widgets/basic/track.tsx` | 2 | `widgets/basic/controls.rs` (`track`) | done: its knob a slider named for screen readers, taking Tab with the ring; a press on the track focuses it; the arrows a step, Shift and Page Up and Down the large step (10), from the value on its step |
| `mainview/widgets/basic/transport.tsx` | 2 | `widgets/basic/playback.rs` | done: Play or Pause a named key (Space and Return press it once), the track named Position |
| `mainview/widgets/basic/use-media.ts` | 2 | `widgets/basic/playback.rs` | done |
| `mainview/widgets/basic/video.tsx` | 2 | `widgets/basic/playback.rs` (a WebKit `<video>` at its ratio, the gpui transport under it) | done |
| `mainview/widgets/basic/words.ts` | 2 | `widgets/basic/` | done |
| `mainview/widgets/call.ts` | 2 | `widgets/host.rs` (`call_tool`, an action's call), `mutations.rs` (`call_tool`, `call_checked`) | done |
| `mainview/widgets/catalog.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/charts/area-chart.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/bar-chart.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/bins.ts` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/calendar-heatmap.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/calendar.tsx` | 2 | `widgets/charts/calendar.rs` (holds the day it came onto, as the original holds the cell) | done |
| `mainview/widgets/charts/charts.ts` | 2 | `widgets/charts/` (each surface an application to VoiceOver, its drawn words labels, `parts::Drawn`) | done |
| `mainview/widgets/charts/data.ts` | 2 | `widgets/charts/data.rs` (a number label as `String(n)`; static props as written, not bound) | done |
| `mainview/widgets/charts/donut-chart.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/ends.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/figures.ts` | 2 | `widgets/charts/figures.rs`, `locale.rs` (Foundation's formatters; compact figures ICU4X's, in the locale, rounded as Intl's) | done |
| `mainview/widgets/charts/fixtures.ts` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/gallery.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/held.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/histogram.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/key.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/legend.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/line-chart.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/lone.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/look.ts` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/meter.tsx` | 2 | `widgets/charts/meter.rs` (`max` as written, divided as JavaScript divides) | done |
| `mainview/widgets/charts/peak.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/point.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/rows.ts` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/scatter-chart.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/segment.tsx` | 2 | `widgets/charts/cartesian.rs` (Recharts' stack, offset none) | done |
| `mainview/widgets/charts/slice.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/sparkline.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/ticks.ts` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/tip-box.tsx` | 2 | `widgets/charts/` | done |
| `mainview/widgets/charts/tip.tsx` | 2 | `widgets/charts/parts.rs` (placed as Recharts' `getTooltipTranslate` in the plot; the keys as its accessibility layer) | done |
| `mainview/widgets/charts/trend.tsx` | 2 | `widgets/charts/cartesian.rs` (axes' words as Recharts' `getTicks`, marks in its layers) | done |
| `mainview/widgets/chat-widget.tsx` | 2 | `widgets/chat_widget.rs` | done |
| `mainview/widgets/check.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/choices.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/entry.tsx` | 2 | `widgets/house/lines.rs` | done: its placeholder the model's as it changes; Enter sends unless with Control or ⌘ or while an input method composes |
| `mainview/widgets/feed.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/host.ts` | 2 | `widgets/host.rs`, `a2ui/`, `widgets/page.rs` | done: createSurface's own components and data model; actions as `{event}`, `{name, context}`, `{functionCall}` or `{call}`, one with no name calling nothing; checks as A2UI's binder reads them (only errors block, the check's message, the function's, "Validation failed"); a refresh during a load fetches again after it; McpApp's `allowedTools` and `allowedFunctions` read through bindings, a function the MCP catalog hasn't run from the surface's own catalog, its frame at most 2000 tall in a part as tall as it asked |
| `mainview/widgets/old-parts.ts` | 2 | `a2ui/mod.rs` | done |
| `mainview/widgets/page-theme.ts` | 2 | `widgets/page.rs` | done |
| `mainview/widgets/pick.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/pictures.tsx` | 2 | `widgets/house/gallery.rs`, `gallery.rs` | done, and past it: a layout of any parts, a strip or a slider (one at a time, a track to scrub); a picture's click opens the pictures full screen (`viewer.rs`), from the one clicked |
| `mainview/widgets/playing.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/row.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/set-mutation.ts` | 2 | `mutations.rs` (`widget_set`), called by `widgets/house/lines.rs` (`run`: Pick's Set, Check's ring, Entry's Enter, Playing's keys) | done |
| `mainview/widgets/swatch.tsx` | 2 | `widgets/house/` | done |
| `mainview/widgets/use-prefetch.ts` | 2 | `widgets/host.rs` | done |
| `mainview/widgets/use-watch.ts` | 2 | `widgets/host.rs`, `net.rs` (`watch`) | done |
| `native/build.sh` | 4 | `build.rs` | done |
| `native/dictation.swift` | 4 | `native/dictation.swift` | done (the same helper) |
| `native/post-build.ts` | 4 | `scripts/bundle.sh` | done: the microphone's prompt |
| `native/quicklook.swift` | 4 | `native/quicklook.swift` | done (the same helper) |
| `native/snapshot.m` | 4 | `native/snapshot.m`, `platform/snapshot.rs` | done: gpui's frame rendered off screen, web views and the window's buttons drawn over |
| `shared/commands.ts` | 3 | `commands.rs`, `spaces.rs`, `menu.rs` | done |
| `shared/dictation.ts` | 4 | `platform/dictation.rs` | done |
| `shared/safe-error.ts` | 5 | `mutations.rs` (`safe_error`) | done |

## Parity: the shell, navigation, pages and settings

| TS file | Rust module | Status |
|---|---|---|
| `shared/commands.ts` (Command, SpaceMenu, MenuModel, spaceLink) | `commands.rs`, `spaces.rs`, `menu.rs` | done |
| `bun/menu.ts` (the menu bar, a space's right-click menu) | `menu.rs`, `base/src/native_menu.rs` | done: an NSMenu at the pointer; About is AppKit's panel |
| `ui/use-commands.ts` | `commands.rs` | done; ⌘D is passed on as `Do(Command::Dictate)` for dictation to answer |
| `ui/use-shortcuts.ts` (SHORTCUTS, Escape) | `commands.rs`, `app.rs` | done; Escape goes up unless the palette, ⌘F's bar, the sheet or a rename has it |
| `ui/use-menu.ts` | `menu.rs`, `spaces.rs`, `settings/mod.rs`, `links.rs` | done for the menu bar, right-click menus, Copy, Settings, an item's link (`OpenItem`); files, pictures, item and widget windows are the chat's, asks' and widgets'; typing's update hold is the platform's |
| `ui/nav.ts` | `nav.rs` | done (`Nav.at`: a chat line to bring into view) |
| `ui/use-history-input.ts` | `app.rs` | done: mouse side buttons, a two-finger swipe |
| `ui/use-track.ts` | `track.rs` | done |
| `ui/band.tsx`, `ui/history-keys.tsx` | `band.rs` | done; tips use gpui's tooltip delay, not 100 ms |
| `ui/rename-field.tsx` | `band.rs` (`RenameField`) | done |
| `ui/spaces.ts` | `spaces.rs`, `band.rs` (`space_menu`), `rail.rs` (right-click) | done |
| `ui/links.ts` | `links.rs`, `main.rs` (`on_open_urls`) | done; the bundle needs the `switchboard` URL scheme (packaging) |
| `ui/palette.tsx`, `ui/palette-choices.tsx` | `palette.rs` | done; matching is case-blind, not accent-blind |
| `ui/find-bar.tsx`, `ui/use-find-in.ts` | `find.rs`, `chat.rs` | done: the chat reaches back to the match and brings it into view, centred |
| `ui/shortcuts-sheet.tsx` | `shortcuts.rs` | done |
| `ui/space-page.tsx` (layouts under 1000 and 720 px) | `app.rs` | done |
| `ui/theme.ts`, `ui/use-theme-sync.ts` | `theme.rs`, `look.rs`, `app.rs` | done; where notifications go is the notifier's (platform) |
| `ui/look.ts` | `derive.rs` (stations) | done |
| `ui/space-view.ts` | `spaces.rs` | done |
| `ui/notify-prefs.ts` | `settings/notifications.rs` | done |
| `ui/kit/button.tsx`, `segmented.tsx`, `select.tsx`, `pick.tsx`, `confirm.tsx`, `float.ts`, `window.ts` | `kit.rs` | done |
| `ui/pane-scroll.tsx`, `ui/parts.tsx` (Tip) | `kit.rs`, `band.rs` | done |
| `settings/settings-window.tsx` | `settings/mod.rs` | done |
| `settings/setting.tsx` | `kit.rs` (`setting`, `group`) | done |
| `settings/general.tsx`, `bun/local.ts` | `settings/general.rs`, `local.rs` | done; the version and Update now read `settings::Updates` and send `UpdateNow` (the updater's) |
| `settings/theme-section.tsx`, `settings/color-field.tsx` | `settings/theme.rs`, `base/src/color_panel.rs` | done: the system color panel |
| `settings/spaces.tsx` | `settings/spaces.rs` | done |
| `settings/notifications.tsx` | `settings/notifications.rs` | done |
| the first frame in its final layout | `net.rs` (`keep_snapshot`), `model.rs`, `theme.rs` | done: the last snapshot and the theme kept on disk |

## Parity: platform and packaging

`src/platform/` is the bun process and its native helpers. The ledger's rows above say what each
file became; what differs on purpose:

- A notification's click opens its space from the click itself (UNUserNotificationCenter's
  delegate), not from the app coming forward within two minutes of one.
- The screenshot is gpui's last frame rendered again off screen (`Window::render_to_image`, from
  gpui's test-support, which is on for it), then the web views and the window's buttons drawn over
  it by `native/snapshot.m`; still no Screen Recording.
- A section's failure (`boundary.rs`) is a panic caught while the section builds its elements;
  gpui can't unwind out of layout or paint, so a panic there is the app's crash.
- Typing's update hold hears every key in a text field (`observe_keystrokes`), no message needed.
- The Keychain is asked with user interaction off: an item another build made answers nothing
  rather than prompting, and the desktop's file is read and written instead.

- Every menu item and shortcut reaches the main window's view whichever window is in front, and
  with it hidden (`lifecycle.rs`); Close, Minimize, Zoom and Full Screen act on the window in front.
  Checked on the mini with real menu presses and keys through the macOS extension.
- A sign-in belongs to the window that started it; closing that window cancels it.
- The composer (`composer.rs`, new here, old Switchboard's quick panel): ⌘/ from any app (Carbon's
  `RegisterEventHotKey` through global-hotkey, `platform/hotkey.rs`: no permission) or Tab on a
  space in ⌘K; the box in a panel that never takes the front; the core's `/route` for where it
  goes. ⌘/'s sheet moved to ⇧⌘/. A quiet copy takes the key only with `SWITCH_GPUI_HOTKEY=1`.
  Checked on the mini with real keys and clicks through the macOS extension, over Calculator.
- Files shared from the iPhone's share sheet (`shared.rs`, new here; the core's `draft.ts`): the
  core's `draft.shared` names the Mac the user is at, and its files join the box in front (the
  composer while it's up, else the page's) as a paste's do, their bytes down from the blobs and
  already up; at no Mac, the one used last takes them into Home's. Checked on the mini in a quiet
  copy against a scratch core.
- Published pages (`links.rs`, new here): a link to one (`<base>/p/<token>`, the brain's publish)
  or `switchboard://page/<id>` opens it in the reader's window (the reader extension's `open`);
  a blank page (the agent's own HTML, its answer's `X-Switch-Page: blank`), an address that isn't
  a page, or one the reader can't read, in the browser. A right-click on one: Open in Reader, Open
  in Browser, Copy Link.
- A quiet copy (`SWITCH_GPUI_QUIET=1`) writes nothing to the core (socket, HTTP, uploads, sign-ins,
  credentials), keeps its data and reports in a folder of its own (`switch-gpui-quiet-<pid>`, swept
  once it's gone) and sends no reports. The app's reports are its own file, never the Electrobun
  app's `~/.switch/desktop-reports.json`. With `SWITCH_GPUI_CALLS=1` it calls extensions' tools for
  their widgets (`POST /widgets/<app>/<tool>`), to try a widget that acts.
- The house's Document (`widgets/house/document.rs`, `reader.rs`, new here): an extension's
  document (the reader extension's), in a chat or a column a line that opens it, in its own window
  the reader, filling it under its title. Its words come from the extension's `content` tool a
  section at a time (a list, so a book scrolls), drawn as Markdown read as a document
  (`markdown::Doc::reading`: pictures' own bytes let in; headings sized by level, room between
  blocks) with the house's math; every word selectable. A selection's popover: `define`'s senses
  and article, Ask (a new thread about the passage) and Highlight; a Wikipedia link opens its
  summary there. Threads down the right (`ask`), each passage washed in ink in the words and opened
  by a click; highlights in yellow. Notes (what a thread's turn pinned with `annotate`, and
  `seen`, other documents' notes on terms this one mentions, under their document's title) in a
  margin right of the words, each level with its words' first line and below the note above it,
  out of the words' flow (under their paragraph when the window is too narrow); the words keep one
  measure beside notes; the note under the pointer darkens its words, and shows Edit and Delete
  in its own document; a click opens its thread (another document's in its window), Edit and Delete under
  the pointer (`editNote`, `deleteNote`). Esc closes an edit, then the popover, then the selection,
  then the thread, then the window; ⌘D looks up, ⇧⌘H highlights, Return asks. Comments (`comment`, `editComment`, `deleteComment`, `resolve`) in the same margin, each a thread with who wrote it: the user's on a bar in their space's ink, Switch's on the agent's bubble (as in a chat; a note keeps its grey bar), folded to its first comment and its latest reply's line: the popover's Comment (⌥⌘M) writes one on the selection or a highlight (a highlight stays yellow under it); a click (on it or its words) opens it to read every reply, reply and Resolve, the user's own offering Edit and Delete under the pointer; Esc closes it. Resolved threads leave the words and the margin, their count at the margin's top showing them again (Reopen); a thread whose words are gone shows them struck at its section's top. Its contents down the left, as a published page's outline: the document's own (a PDF's bookmarks, an EPUB's contents, `content`'s `outline`) or its headings' top two levels, the section being read marked as it scrolls, a click going to one; shown where the words keep a measure beside them, ⌃⌘S (the shared list's Contents) shows or hides it, none without headings. `SWITCH_GPUI_PAGES=view:<app>/<name>?<key>=<value>`
  opens a widget's window for a look; the desktop's `open_view` tool opens one for the agent.
- A window comes out of full screen where it went in (AppKit leaves its top under the menu bar).
- Cutover: the Electrobun app's Keychain item doesn't answer the Rust app with prompts off, but the
  desktop's `~/.switch/desktop-credential.json` holds a credential its core takes on both Macs, so
  the first launch takes it with no pairing (checked on the mini, read-only).

Packaging:

- `build.rs` builds the Swift helpers beside the binary and compiles `snapshot.m` in.
- `scripts/bundle.sh` makes the app: icon, helpers in `Contents/MacOS`, the microphone's
  entitlement and prompt, its name, id, version and update feed from the environment, signed with a
  Developer ID (hardened, timestamped) when given one, else ad hoc. It registers the `switchboard`
  scheme only when told (`SWITCH_APP_SCHEME`): a test copy beside the live app would take its links.
- `scripts/ship.sh` (on the server, from this branch; never main's deploy): builds a commit, signs
  with the deploy's identity, notarizes and staples, and publishes to `~/.switch/updates-gpui`
  (`update.json` and the zip), served by `ax.switch.updates-gpui` on loopback and Tailscale Serve on
  port 8446. It's "Switch GPUI" under `<appId>.gpui` beside the live app; `SWITCH_GPUI_LIVE=1`
  builds it as the live app (its name, `appId`, the scheme), for the cutover. The live app's
  Electrobun updater can't install it: the cutover installs it once by hand, and it updates itself
  from then on. Not yet run on the server: the plan below.

### The update feed's first run (a plan; not run: the user's call at cutover)

On the server (the mini), as its user, with nothing else of the cutover needed first:

1. Check the ports are free: `tailscale serve status` has nothing on 8446, and
   `lsof -nP -iTCP:4881 -sTCP:LISTEN` shows nothing. (8443 is the Electrobun app's feed; 8444 is
   taken by something else, which is why this one is 8446.) Free disk: the build's target in
   `~/.switch/gpui-target` takes about 3 GB.
2. The branch is on the server: `git -C ~/.switch/repo.git rev-parse gpui-desktop` (every landing
   pushes it there).
3. Run the lane from the branch itself:
   `git -C ~/.switch/repo.git show gpui-desktop:apps/desktop-gpui/scripts/ship.sh | sh -s "$(git -C ~/.switch/repo.git rev-parse gpui-desktop)"`.
   For the cutover build, `SWITCH_GPUI_LIVE=1` in front of `sh` (the live name, `appId`, the
   `switchboard` scheme); without it, "Switch GPUI" under `<appId>.gpui`, beside the live app.
   It checks out `~/.switch/gpui-src` at the commit, builds (utility QoS), signs with the deploy's
   identity, notarizes and staples (Apple being slow leaves it signed, not stapled), packs the zip,
   writes `update.json` and swaps `~/.switch/updates-gpui` in whole, then sets up the feed: the
   `ax.switch.updates-gpui` LaunchAgent (python's http.server on 127.0.0.1:4881) and Tailscale Serve
   on 8446. Its log: `~/Library/Logs/switch/gpui-build.log`.
4. Check it: `curl -s https://<server>.<tailnet>:8446/update.json` from another Mac on the tailnet
   names the version, commit and SHA-256; `codesign --verify --deep --strict` and
   `spctl -a -vv` on `~/.switch/gpui-src/apps/desktop-gpui/build/<name>.app` pass.
5. Install the app once by hand on each Mac (the Electrobun app's updater can't install it): the
   zip from the feed, unzipped into /Applications. From then on it updates itself from the feed.
6. Each later release: step 3 again. Undo: `launchctl bootout gui/$(id -u)/ax.switch.updates-gpui`,
   `tailscale serve --https=8446 off`, remove `~/.switch/updates-gpui`, `~/.switch/gpui-src` (a
   worktree of repo.git: `git -C ~/.switch/repo.git worktree remove`) and `~/.switch/gpui-target`.

## Web content (`base/src/webview.rs`)

A page (an extension's MCP App, an agent's page, an ask's live view, a video or a sound) is a
WKWebView laid over the window where its element is: a clip view the size of what clips the element
(a chat's list, the widget column) holds it, so it's cut at their edges; each frame the element's
prepaint says where it goes, and a frame it isn't drawn hides it. `webview::slot(view, height)` is
the element; `WebView::new(window, Source::Html | Source::Sandboxed | Source::Framed, scripts, cx)` the page, which talks
to its host as a frame talks to its parent (`messages()` in, `post()` out; a hidden frame stands in
for the parent). `widgets/page.rs` answers the MCP Apps bridge.

- The frame lead is gone: where each page goes is worked out in a frame's prepaint and put on the
  view as the next frame starts (`window.on_next_frame`), the vsync gpui's Metal frame shows on.
  Checked on the mini by screen capture mid-scroll at 600 px/s over Home's agent page: the page and
  its row's rules stay together to the pixel (with the lead it was about 16 px).
  (the Metal layer's present-with-transaction flag isn't reachable: gpui's renderer resets it after each native frame.)
- The wheel: the view hands the wheel's up and down to the window (the list under it) when it
  lies at its own height; across stays the page's, and a page that fills a window or a remote
  screen keeps it all. Over a part of the page that scrolls itself, that part takes it until it's
  at its end in the wheel's way, then it goes on to the window, as a frame's does to its parent.
  Checked with a real wheel on the mini (CGEvent pixel wheel posted from a process with
  Accessibility): Home's widget column scrolls under the pointer over its pages.
- No WebRTC in any page (WebKit's peer connection preference off): its connections reach out past
  any CSP or content rule. Checked on the mini (`SWITCH_GPUI_PAGES=keys`, `framed-keys`, with a
  listener on 3478/UDP and 3479/TCP): before, a page and a page in a sandboxed frame both reached
  it (7 STUN packets, 1 TURN connection); now `RTCPeerConnection` isn't there and nothing arrives.
- The keys are a page's only when the user clicks into it (or the app hands them over, as a live
  screen does): the web view refuses first responder otherwise, so a page's `focus()` can't take
  them from the app's field, and a click anywhere else in the window gives them back. Checked on
  the mini (`keys`, `framed-keys`, AppKit events through the app's queue): before, the page heard
  every key, even after a click on the app; now it hears none until clicked, then none after a
  click on the app.
- A refused page doesn't leave the keys on the window: AppKit takes them from the app's view
  before asking the page, and a refusal left them on the window itself, where every key beeped (a
  live view loading, reconnecting or coming back on screen while the message box had the keys; a
  standalone AppKit check on the mini showed the window as first responder after the page's load).
  The app's view takes them back right after, and when a page that had them is hidden or goes; the
  main window, like an ask's, also takes them when no view has them
  (`scripts/check-relay-typing.sh` focuses Home's box, adds an ask with a stand-in live view, and
  types).
- An app's page: frames from its `frameDomains` load (its CSP's `frame-src`, WebKit's rules, and
  the guard letting a frame of its own go there); a link to a new window or the top is stopped as
  it's clicked, before WebKit reaches for it; a CSP host matches whole, not as the start of a
  longer one; it runs as a secure context, so what its permissions grant works; `alert`,
  `confirm` and `prompt` show as AppKit's alert (A2UI's frame allows modals); VoiceOver calls it
  by its accessibility label, else its title, else "MCP App". Checked on the mini
  (`SWITCH_GPUI_PAGES=web`, with a listener): the allowed frame's request came, the other frame's
  and the clicked link's never did; `isSecureContext` true, `crypto.subtle`, `getUserMedia` and
  the clipboard there. The modals and the title weren't driven.
- Clicks through a picture that's a key (the portal's live screen on an ask card): `passthrough`.
- An app's or the agent's page is sandboxed as A2UI's frame is (`Source::Sandboxed`): an opaque
  origin, the catalog's CSP first in its head (no network, frames or forms beyond its `csp`), held
  to its document (a link goes through `ui/open-link`), camera, microphone, location and clipboard
  only as its `permissions` say. It calls only the tools its `allowedTools` lists (an agent's page
  none), and its bridge is the catalog's whole (`widgets/page.rs`): the protocol version it asks
  for when spoken, else the latest; its host context's changes alone (the appearance the app shows, as its media query says
  too; the locale this Mac's first language); its bound data whole when it's
  ready, then what changes of it field by field, never its own writes back; the catalog's own
  functions (`widgets/functions.rs`: `updateDataModel`, `transformData` by JMESPath, `split`,
  `regexCapture` in the portable, safe subset, `callMcpTool` unconfigured as on the desktop), any
  other not found; a tool's answer as the extension gives it, a body that isn't JSON as a failure;
  its height at least 100 at once with no cap, its width as asked (200 to 3000); an empty
  `htmlContent` keeps its frame, empty; a `csp` or `permissions` key the schema hasn't refuses the
  part. Checked on the mini with `SWITCH_GPUI_PAGES=bridge`.
- Anything gpui draws over the window (⌘K, a menu, a popup, a sheet, a tooltip) puts
  `webview::covering()` in itself: a page laid out under it hides while it's there. Something
  small that lies over pages as the list's own (Latest ↓, the overlay scroll thumbs) puts
  `webview::cutting()` in itself instead: its box is masked out of the pages under it, and clicks
  there go to the window.
- Copy from a page: Edit ▸ Copy reaches the page when it has the keys, and its `copy` isn't
  cancelled. Checked on the mini (`SWITCH_GPUI_PAGES=copy`): words selected in a sandboxed page
  land on the pasteboard.
- Cost: three WebKit processes for the first page, about 69 MB (GPU 27, network 11, content 31).

## Terminals (`src/terminal`)

Past the Electrobun app, which had none. A shell on this Mac, drawn natively: Alacritty's emulator
and PTY (`alacritty_terminal` 0.26, as Zed's terminal uses it), not libghostty-vt (0.2, its API
not stable yet, every type `!Send`, a Zig-built C library under it). Alacritty's is the one in
Rust that years of daily use have proven: xterm's modes, the alternate screen, mouse reports,
bracketed paste, OSC 52, kitty's keyboard flags, wide letters, scrollback, its own selection.

- Where: pinned in a space (`desktop-<mac>/terminal` placements, Add Terminal ⇧⌘T or the space's
  menu, or the agent's `terminal_open` with `space`) in the widget column, or in a window of its
  own (New Terminal ⌘T, `terminal_open`). The Mac in the placement is where its shell runs:
  another Mac's column doesn't draw it. Input: `cwd`, `command` (typed into the shell once it
  starts, so the shell stays when it ends), `rows`.
- A restart ends the shell (the PTY closes, SIGHUP); a pinned one starts a fresh shell when next
  drawn. A shell that ends leaves its last screen and `[exited N]`; Return starts another.
- Keys: while it has the keyboard every key is the program's, Esc and Tab too; ⌘ keys stay the
  app's but ⌘C, ⌘V, ⌘A; ⌘Esc leaves for the message box. Words come through the Mac's input
  handler (⌥'s letters, dead keys, input methods). A program asking for the pointer gets presses,
  drags and the wheel (⇧ keeps them for selecting); otherwise a drag selects in the grid (twice
  words, three times lines; Alacritty's selection: a grid's, which the kit's runs of words don't
  fit), the wheel scrolls the history, then the column.
- Colours: the Look's background and ink, Tomorrow's sixteen moved toward the ink until they read
  on it, xterm's cube and greys; a program's own (OSC 4, 10, 11) win, and it's answered when it asks.
- The agent: the desktop extension's `terminal_open`, `terminal_list`, `terminal_read` (screen,
  cursor, up to `history` lines above), `terminal_send` (`text`, then `keys`; answers the screen
  once output is quiet 300 ms), `terminal_close`; events `terminal.opened`, `terminal.exited`. A
  quiet copy with `SWITCH_GPUI_MCP=<socket>` serves the same tools on a socket of its own.

## Hot reloading

`sh scripts/dev.sh` runs the app with hot reloading (UI SDK for gpui's `hot-reload`, on Subsecond,
through `dx serve --hot-patch`): a debug build, quiet beside the live app, as "Switch Dev"
(`Dioxus.toml`). A saved change to a render, or to the app code it calls, is patched into the
running app in about 5 to 8 seconds (the app crate rebuilt and relinked), its state kept. A change
to a type's layout, a dependency, `build.rs`, the kit or `base/` is rebuilt and relaunched.

Each patch carries its own copy of every `static` and thread-local in the app crate, from its
initial value, so what must outlast a patch lives in `base/` (crate `switch-gpui-base`), which a
patch only calls into: the Objective-C classes (`webview`, `native_menu`, `color_panel`, the
notification delegate) and the app's state, declared with `base::kept!` (a `static`) and
`base::kept_local!` (a thread-local), read as before. A cache that refills when empty (a
`LazyLock<Regex>`, a formatter) stays a plain `static`.

## Looking at it without a screen

`--features shot`: `SWITCH_GPUI_SHOT=<dir> SWITCH_GPUI_PAGES=home,<space>,thread:<id>` saves each
page's frame with gpui's own renderer (native views like the web view aren't in it);
`SWITCH_GPUI_TOUR=1` times space switches and scroll frames and prints them. Pages `widgets` and
`asks` expand to each space with widgets placed or asks, `ask:*` (or `ask:<id>`) to each open ask's
window; `charts` the charts' gallery (with `SWITCH_GPUI_DRIVE=1`, each section's first chart
again under the pointer and from the keys); `copy` copies from a sandboxed page. Between pages,
`click:`, `dbl:`, `hover:`, `down:`/`drag:`/`up:`, `wheel:<x>:<y>:<dy>` and `key:<keystroke>` go to
the window last shot (`viewer` makes that the full screen's, `main` the main window again;
`key:nsv:<click|dbl|drag|pinch|wheel|cmdwheel|key>:…` posts real AppKit input to it, a pinch as a
trackpad's magnify); `fixture:<file>` adds the asks in a JSON array to this copy's brain only
(nothing reaches the core), `close:<id>` closes one as done and `reopen:<id>` opens it again.
`SWITCH_GPUI_WHEEL=x,y,px,seconds` (with `SWITCH_GPUI_SIZE`,
`SWITCH_GPUI_AT`) turns the wheel a step a frame on Home, for watching a web view keep to its row;
the mini's macOS extension's `screenshot` tool sees it. Launch with `-ApplePersistenceIgnoreState
YES`, or a crashed run's restore prompt holds the next one.

## The cutover

The Rust app takes the Electrobun app's place on each Mac by being installed as
`/Applications/Switchboard.app`, built as the live app (`ship.sh` with `SWITCH_GPUI_LIVE=1`: the
live name, bundle id and the switchboard scheme). What it keeps is its bundle's own
(`~/Library/Application Support/<id>/gpui`: outbox, marks, kept snapshot, theme), so a side-by-side
or test build never shares an outbox, a mark or a credential with it. Only the copy installed at
that path carries over Electrobun's outbox (commands not yet answered, Not sent messages, held
Undos, drafts with their reply rows and files), and only once no app with Electrobun's bundle id
runs; it does so once, marked in `gpui/carried/<id>.json`, files still owed tried again on later
launches. `cutover.rs`, `outbox.rs`; `scripts/cutover.sh` does the steps below.

1. **Quit Electrobun first.** `cutover.sh install` asks it to quit and waits until no app with its
   id runs; a held Undo answered there after it quits can't be undone in the Rust app's place.
2. **Install with the script**, on each Mac: `scripts/cutover.sh install <the live build's .app or
   .zip>`. It checks the build (the installed app's bundle id, the switchboard scheme, its
   signature), keeps Electrobun aside, puts the build in `/Applications/Switchboard.app`,
   registers it for the switchboard scheme (and the kept copy off it), and opens it.
3. **The credential, on each Mac.** The script says whether `~/.switch/desktop-credential.json`
   or the Keychain's `Switchboard` item holds one for this Mac's core (never what it is). The live
   build uses that one and keeps any new one there; with none it mints one on the core's own Mac,
   else pairs.
4. **Remove the side-by-side app.** The script quits and removes `~/Applications/Switch GPUI.app`
   (and `/Applications/Switch GPUI.app`); its data stays in its own folder.
5. **Stop Electrobun's publishing** once every Mac has switched: main's `scripts/ship.sh` no longer
   publishes the TypeScript app's feed, so no Mac is updated back to it.
6. **Pending reports.** The script carries `~/.switch/desktop-reports.json` (crash and hang
   reports not yet in the brain) into the Rust app's (`Application Support/<id>/reports.json`),
   which sends them, and leaves the old file as `desktop-reports.carried.json`.
7. **The shared `update-tried.json`.** Both apps keep their last update tried at
   `Application Support/<id>/update-tried.json`; the script moves Electrobun's aside
   (`update-tried.electrobun.json`) so the Rust updater starts clean, and a rollback puts it back.
8. **Rollback.** `scripts/cutover.sh rollback` quits the Rust app and puts the kept Electrobun app
   (`~/.switch/rollback/Switchboard-electrobun.app`) back, registered for the scheme, its update
   record restored. Electrobun's own stores were only ever read, so it opens where it left off;
   what the Rust app sent meanwhile is in the brain (a command sent again under the same id is a
   no-op there).

## The data layer (agent 5): what views use

- `model(cx)` is the brain: `m.brain` (spaces, threads, chats, transcripts, pending, asks, revising,
  closed, widgets, prefs, connections, subscriptions, extensions and `extension_info`, credentials,
  activities) and `m.derived` (stations, marks, running `Work` with its live `step`,
  asks and children per space). `derive.rs` has the rest of derive.ts as functions: `chat` (a
  space's lines as its column shows them, pending last), `undelivered`, `unread_at`, `unread`,
  `subtree`, `live`, `warmest`, `activities`, `widgets`, `title_of`, `ask_of`, `live_step`,
  `app_names`, `typing_since`, `above`, `space_of`. `brain.transcript(thread)` is use-transcript.
- Subscribe on the model to `Heard` (each batch of live events, for widgets' refresh) and
  `BrainEvent`: `Snapshot`, `Restored(place)` (a "Not sent" message's words back in a box).
- Every command is a method on `Model`, typed, optimistic where the TS is, all through the
  outbox. The chat's (`model.rs`): `command`/`command_as` (any command, an `Answer`), `post`,
  `post_message(Post)` (files: chosen ones upload before it goes), `read`, `react`,
  `edit_message`, `retry`, `stop`, `steer`, `forget`, `change`. The rest (`mutations.rs`, each a
  `Task<Result<…, String>>`): `send`, `restore`, `choose` (uploads at once; `m.uploads` has each
  chip's state), `act(Act::…)`, `emit`, `edit_memory`, `set_pref`, `hold`/`unhold`/`done`
  (held for Undo), `edit_item`, `keep_edit`, `kept_edit`, `item_drafts`, `reopen`, `reply_on`,
  `answer_sealed` (HPKE, as switch-ext-kit seals), `call_tool`, `call_checked`, `widget_set`,
  extensions install/update/remove, `verify_connection`, `disconnect`, `approve`/`deny`/`revoke`,
  `offer`, `select_profile`/`save_profile`/`delete_profile`, `add_provider`, `add_account`,
  `account_request`. Chats and transcripts: `want_chat`, `older_chat`, `reach_chat` (pages until a
  seq is held), `want_thread`, `older_thread`, `retry_thread`.
- Reads that aren't the sync (`queries.rs`), called in render, observed through
  `queries::entity(cx)`: `models`, `accounts`, `registry`, `find`, `find_in`, `memories`, `system`,
  `needs`; `invalidate(prefix)`.
- `outbox.rs` keeps commands and drafts across relaunches (`draft(place)`, `set_draft`); `files.rs`
  has `choose`/`choose_paths`, `type_of`, `size_of`, `blob_url`, `image_blob`. `Net` has
  `core_url` and `portal_url` (credential in the address, for web views), `watch(types)`, `get`,
  `post`, `http`, `request`, `fetch_url`. `SWITCH_GPUI_QUIET=1` sends nothing (for looking at the app on the mini).
- A message being sent draws its files from their bytes here (`attached::sending`), as its line
  will: a picture from the kept bytes, a video, sound or model from a link under its name
  (`own.rs`). Each file sent from here stays linked under its blob for a day, so its line reads it
  from this Mac, draws the decode its bubble had until its own is in, and keeps the bubble's player
  or model: no empty box or reload as it lands.
- Pictures: `Pictures::get` decodes at chat size (720 px); `Pictures::sized(hash, format, px)` at
  a drawn size; `Pictures::local(path, px)` for a chip. ImageIO decodes straight at that size (HEIC
  too); bounded (48 MB decoded, 16 MB fetched), textures freed as they go. On the mini after ten
  spaces: 345 MB footprint (495 before ImageIO, 440 in the slice); switches one frame (16.6 ms
  median, 19.9 max); Home alone 140 MB.
- The first frame: the last snapshot frame is kept on disk by core (`net.rs`) and read before
  the network; `brain.kept` is true until the live one lands.

## Windows

The app builds for `x86_64-pc-windows-msvc` from the same code: what's the Mac's is behind
`cfg(target_os = "macos")` (the objc2 crates, the Keychain, wgpu on Metal, the Swift helpers and
`native/snapshot.m` in build.rs), and Windows has its counterpart where one was quick: Win32 for
`platform/appkit.rs`'s calls (`platform/win32.rs`), Credential Manager for the credential (keyring),
gpui's toasts for notifications, the window's picture from gpui's frame, image-crate thumbnails,
PowerShell in a ConPTY for terminals, Ctrl for ⌘ in every binding and the keys shown
(`commands::key_binding`, `platform_glyphs`), and in the views' own key handlers
(`commands::primary`), Consolas for Menlo, and caption keys at the band's right end. Built with `cargo xwin build --target
x86_64-pc-windows-msvc` (a debug build compiles gpui's shaders as it starts, from gpui's source path;
a release build compiles them with the Windows SDK's fxc, so it builds on Windows).

What the Mac's AppKit and helpers do, on Windows (each checked on a real Windows Server 2025 desktop
at 1600x1000, driven by real pointer and keys):

- Files to and from the clipboard (`platform/clipboard_win.rs`, `pasteboard` there): Copy puts a
  file on it as Explorer's Copy does (CF_HDROP, a copy not a move), a picture also as PNG and a DIB,
  so it pastes into Paint or a browser as the picture and into Explorer as the file. A paste in the
  chat takes files Explorer copied, else a picture's data (PNG, else a DIB made PNG), as chips
  (`files::pasted`). Share opens Windows' share window for the file
  (IDataTransferManagerInterop, from the message loop after the menu's click: `appkit::later`).
  Checked: two files pasted from Explorer became chips and sent; Copy Image pasted as a 320x200
  picture and as the file; Download, Open (the default app, ShellExecute) and Show in Explorer.
  Windows Server shows its share window with no targets ("couldn't show you all the ways"), as it
  does for Explorer's own Share; Windows 11 lists its apps there.
- Right-click menus, the menu bar's menus, the color panel and About (`platform/menus_win.rs`, as
  `native_menu` and `color_panel`): each a window of the app's own drawing (gpui's pop-up kind: out
  of the taskbar, on top, rounded by DWM as Windows 11's menus are), in the app's look. A menu opens
  at the pointer, flips at the display's edge, takes ↑↓, ↵, Esc, ←/→ through submenus (a submenu's
  name heads it, a click goes back) and a letter, shows each item's shortcut as the window binds it
  (Ctrl+Shift+N), and goes when another window takes the front. Windows has no menu bar: the band's
  first key (≡) and F10 open the menu bar's menus as one menu, the Mac's own items (Hide Others,
  Show All, Bring All to Front) left out. The color panel is UI SDK for gpui's color picker (area,
  hue, swatch, hex), one window whose choice reaches whoever opened it last, as AppKit's shared
  panel's. Checked: a space's menu (Copy Link copied its link), a file's menu, ≡ and F10 into Help ▸
  About and View, the theme's swatches into the panel.
- Every window's strip (Settings, a widget's, an ask's, a terminal's, the reader's): Windows' caption
  keys at its right end (`kit::caption_keys`, `kit::close_key` for a panel), no room for traffic
  lights at its left (`kit::lights`), and dragging by Windows' own move loop (`appkit::start_move`,
  WM_NCLBUTTONDOWN on the caption, posted so it starts after gpui's event). A window made unseen
  (the composer) is shown the first time by gpui, where and as big as it was made.
- The terminal's program in front and its folder (`terminal/proc_win.rs`): ConPTY has no process
  group, so the program in front is the shell's newest descendant (conhost aside), its folder read
  from its process parameters; a console's default title (the program's path) isn't taken as a title.
  The terminal's own Copy, Paste and Select All are Ctrl+Shift+C/V/A (Ctrl+C is the shell's), Leave
  Ctrl+Alt+Esc. Checked: `ping` in front showed "PING C:\test", the folder "~" at home.
- Open in Terminal (`asks/terminal.rs`): Windows Terminal (`wt.exe`) where it's installed, else a
  PowerShell console of its own, in the command's folder with the command typed at the prompt
  (PSReadLine's buffer) waiting for ↵, the script removing itself. Checked from an item's card.
- Days, times and figures in the PC's language (`platform/icu_win.rs`): Windows' own ICU
  (icuin.dll) with CLDR's skeletons, as Foundation's formatters on a Mac; the clock (12 or 24 hours)
  as the user set it. Checked with the culture set to de-DE.
- The sign face: Datto's D-DIN Condensed (DIN 1451, OFL; `fonts/`) carried by the app as
  "Switch Sign", its width marked normal and renamed as the OFL asks of a changed copy: gpui asks
  DirectWrite for normal widths only, so Windows' Bahnschrift Condensed was never found.
- "This Mac" reads "This PC" where the app names the machine (`helpers::MACHINE`), "Show in
  Finder" "Show in Explorer", "Quick Look" "Preview".
- Messages' tapback glyphs are the Mac's own art: on Windows `tapback.rs` draws its own.

- Video and sound (`media_windows.rs`, `platform/media_engine.rs`): `media.rs`'s calls, look and
  behavior (one plays at a time, tiles, the full screen's keys, a sound's line) on Media
  Foundation's media engine, one per player on a thread of its own, its sound to the default output.
  A video's engine runs in frame-server mode on a Direct3D 11 device (the GPU's, else WARP) and each
  new frame comes back as a gpui picture, as gpui's surface is the Mac's alone. Checked: mp4 (H.264,
  AAC), mov, mp3, m4a and wav play with sound and keep time; a video full screen plays with its keys.
  webm (VP9, Opus) can't without the Store's VP9 and WebM extensions (Windows 11 usually has them):
  then a tile stays on its black frame, its key does nothing, and the preview window shows the file
  with "Windows can't play this video" and Open.
- Dictation (`platform/dictation_windows.rs`): the app itself as `switch-gpui --dictation` speaks
  `native/dictation.swift`'s protocol to `dictation.rs`, so the composer's keys, meter, Ctrl+D and
  errors are the Mac's. It hears the default microphone through WASAPI (cpal) and recognizes on the
  PC with whisper.cpp (whisper-rs; base.en, or base for another system language), its ~148 MB model
  fetched from Hugging Face at a pinned commit and checked by SHA-256 the first time, into
  `%LOCALAPPDATA%\Switch\speech`. The phrase under way is read again about twice a second (its
  words volatile) and is final once a pause ends it. Windows.Media.SpeechRecognition was tried
  first: its dictation needs Online speech recognition on (Microsoft's cloud) and hears only a
  microphone. No microphone is "No microphone"; one Windows' privacy settings keep from desktop apps
  is "Microphone not allowed", its key opening Settings' Microphone page.
  `SWITCH_DICTATION_WAV=<file.wav>` hears a file instead, at its own pace. whisper.cpp is built for
  x86-64-v3 (AVX2, `.cargo/config.toml`), which every PC Windows 11 runs on has; its C++ needs clang
  19 or MSVC (the MSVC STL), and bindgen libclang. Checked: whisper.cpp's JFK sample and a spoken
  sentence came out word for word; live words and the meter in the composer, ✓ kept them, ✕ dropped
  them; "No microphone" on the real device path.
- Quick Look is the preview window (`preview.rs`, `platform/preview_win.rs`), opened by
  `quicklook::show` wherever the Mac opens Quick Look (a file's menu's Preview, a picture in the
  agent's words). A picture fits it; a video plays and a sound shows its icon and line; a PDF's
  pages (Windows.Data.Pdf) run down it; text and code show in the monospace; a 3D file turns as in a
  chat (`model3d.rs`, whose wgpu runs on Direct3D 12 here, on WARP where there's no GPU); other files
  show in their type's own preview handler (IPreviewHandler, Explorer's preview pane's: RTF, fonts,
  mail, Office's once it's in) in a child window of its own, else as their icon, name and size with
  Open. ← and → (↑ and ↓ too) go through the files it was given, Esc or Space closes it, its strip
  has the name, Open and the caption keys. `SWITCH_GPUI_PREVIEW=<files by commas>` opens one.
  Checked, light and dark: a sent message's PDF and .docx from the file's menu, and a picture, mp4,
  webm, mp3, PDF, Rust source, STL, RTF and a font stepped through with the arrows.

- Web content (`base/src/webview_windows.rs`, the `webview` module on Windows): `webview.rs`'s API
  on WebView2 (webview2-com), each page a WebView2 controller in a child window of gpui's (a "clip"
  window the size of what shows of the element, the page inside it at its own place, so a chat's list
  or the widget column cuts it at their edges), point by point as the Mac's section above has it:
  - Placed in the frame's paint, once every page and overlay has said where it is, and hidden on a
    frame that doesn't draw it. A window's move reaches the screen a composition after a frame gpui
    shows from the same paint, so the move waits for the composition that takes it (DwmFlush) and
    gpui's frame lands on the same one. Checked by screen capture after each of a run of wheel
    notches over a chat with an agent's page: before, the rows led the page by a step in about 4 of
    10 captures; now in 1 of 36. At 150 % the page sits on its row as at 100 %.
  - `covering()` hides a page under it (Ctrl+K's palette checked over a chat's page); `cutting()` cuts its
    box out of the page's window region, so it shows and takes the clicks (Latest ↓ over a page,
    clicked: the chat went to its end).
  - The wheel: WebView2 takes it in its own process, so the page's script hands the up and down of a
    page at its own height back as the wheel's own message to gpui's window; a part of the page that
    scrolls itself keeps it until it's at its end in the wheel's way. Checked with a real wheel: two
    notches down and up over the page's own list scrolled it, the third went on to the chat; the
    widget column and a page in a widget's window too.
  - The keys are a page's only once clicked or handed over (`focus`, a live screen opened): one it
    takes on its own goes back to gpui's window, and a click anywhere on gpui's window takes them
    back. `SWITCH_GPUI_PAGES=keys` and `framed-keys` (real clicks and keys, `SendInput`): untouched,
    gpui's window had them and the page heard nothing; clicked, the page's (Chrome_WidgetWin_1) and
    it heard "b"; after a click on the app, gpui's and it heard nothing. The ask's controller takes
    them as it opens.
  - Sandboxed as A2UI's frame: each page is served from its own address on a host that isn't on the
    network (`http://page.switch.invalid/<n>`) by the controller's resource handler, a sandboxed one
    with a CSP `sandbox` header (an opaque origin: no storage, no same origin) and the catalog's CSP
    first in its head; every other load is refused unless its CSP's domains name it; any navigation
    but its own document, a frame of its own from its `frameDomains` and a framed page's address is
    cancelled; no new windows (a link goes through `ui/open-link`); no downloads; a sandboxed page in a private profile;
    camera, microphone, location and clipboard only as `Sandbox` says, every other permission
    refused; no WebRTC (its peer connections taken out of every frame as it starts, and its UDP off).
    `SWITCH_GPUI_PAGES=sandbox`: each trick's CSP first, fetch, image, storage and clipboard refused,
    the allowed one's fetch went, navigation refused and "still here". `web`, with a listener: the
    allowed frame's request came, the other frame's and the clicked link's never did (the refused
    frame still opens a bare TCP connection to its host, no request sent); a secure context
    (`isSecureContext`, `crypto.subtle`, `getUserMedia`, the clipboard there). `keys`, with a
    listener on 3478/UDP and 3479/TCP: `RTCPeerConnection` undefined and nothing arrived.
  - `alert`, `confirm` and `prompt` as Windows' own dialogs over the window (a message box, and a
    dialog with a field for `prompt`). Checked: all three answered, the page heard OK, true and the
    typed words.
  - Its accessibility name is its window's: UI Automation finds the page as a pane named by
    `set_title` ("MCP App" for the probe).
  - Copy: Ctrl+C and the page's own right-click menu copy what's selected; Edit ▸ Copy from the
    band's menus reaches the page that had the keys as the menus were opened (as the user's own act,
    through DevTools' `Runtime.evaluate` with a gesture). Checked: a word double-clicked in a page,
    then ≡ ▸ Edit ▸ Copy, was on the clipboard; after a click on the app, it wasn't.
  - `passthrough` makes the window transparent to clicks (the ask's live view: a click on it opened
    the controller); `messages()`, `post()`, `eval()` as on the Mac (`bridge`: every line as the
    Mac's).
  - The appearance the app shows, as the page's `prefers-color-scheme` (DevTools' media emulation;
    the profile's preference alone doesn't reach a private profile). Checked by Light or Dark both
    ways.
  - A sound's page, laid out at no height, is still shown to WebView2 as an empty pixel: a page never
    shown loads no media. Checked: an AudioPlayer's length showed, Play ran its time to 0:06 and
    WebView2 said its document played sound from start to end.
  - No WebView2 runtime: `WebView::new` answers None and pages stay empty, the app as before
    (checked with WEBVIEW2_BROWSER_EXECUTABLE_FOLDER pointing nowhere).
  The pages' data is in `%LOCALAPPDATA%\Switch\WebView2`. `SWITCH_GPUI_PAGES` probes build on
  Windows now (`shot.rs`'s and the galleries' AppKit parts behind cfg).

### The carried core (a PC of its own)

A PC is a Switch of its own as a Mac is with the release build: the app carries the core and runs
it under this user's `~/.switch`, nothing tunneled.

- **Layout** (agreed with the installer's): `<app dir>\core\` is `scripts/build-core.ts <dir>
  bun-windows-x64`'s output: `switch.exe`, `provider-runtime\` (the Cursor SDK's packages copied
  flat, no symbolic links, and Node with npm) and `version` (the build's commit and time, which the
  app compares). Beside them `switch-keeper.exe`, cargo's second binary (`src/keeper.rs`), built
  with the app and signed like `core\switch.exe` (the app also takes it from beside its own exe).
- **Install, start, swap** (`platform/standalone_windows.rs`, standalone.rs's counterpart): at each
  launch (and `switch-gpui --install-core`) the carried core is copied to `~\.switch\app\core` when
  its `version` differs: the running one stopped, `brain.db` (and its WAL) copied to
  `~\.switch\backups\<time>-update.db` (three kept), the old folder kept as `core.prev`, and put
  back if the new one doesn't serve within a minute. It only touches a `~\.switch` it made
  (`~\.switch\standalone`), and writes the first `config.json` (the first free port from 4871,
  `provides: always-on, browser`) as the Mac's does. Setup's machine name restarts it.
- **Kept running** (`platform/keeper.rs`): `switch-keeper.exe`, a windowless process, as launchd's
  KeepAlive: HKCU's Run key (`Switch Core`) starts it at login, the app starts it when it isn't
  running; no admin, no service, no Task Scheduler. It runs `switch.exe` with no window, its output
  to `%LOCALAPPDATA%\switch\logs\core.log` (10 MB, then `core.log.1`), with PATH as a login now
  would have it (the registry's), so Git or Python installed since are found; a core that ends is
  started again, ten seconds apart at most. One keeper per `~\.switch` (a named mutex); a named
  event asks it to stop: Ctrl+C to the core's hidden console (its graceful end, as SIGTERM), a kill
  after 30 seconds. The app starts it with CreateProcess inheriting nothing, out of the app's job:
  std's spawn handed it the app's own redirected output, held open as long as the keeper ran.
- **Setup** (`settings/setup.rs`): developer tools are Git for Windows and Python (found on PATH or
  where winget puts them), installed for this user by winget (`--scope user`), the core restarted
  after so it sees them; Chrome's links open Chrome; Show folder is Explorer's `/select`.
- **The core on Windows** (`packages/agent/src/windows.ts`, kernel32, ntdll and crypt32 through
  bun:ffi): the brain's one-core lock is its file opened shared with no one; process records and
  reaping read the process table (Toolhelp; a start is its FILETIME, an orphan one whose parent is
  gone or younger); connections' secrets are files in `~\.switch\keychain` as on Linux, each sealed
  to the user by DPAPI; scripts run under Git for Windows' `sh`, each run in a named job object (a
  process group and its mark elsewhere) found after the host restarts and ended whole, the shell
  opening its own log (an append handle can't be a child's output); `sb`/`switch` stubs also as
  `.cmd`; PATH is joined with `;` and named `PATH` for children; backups run `backup.sh` under Git's
  sh at nice 19 (Git carries no flock: the core's lane and one core per brain keep them one at a
  time); the preview browser is Chrome for Testing's win64 headless shell, unpacked by Windows' tar,
  which also reads iPhone passes' zips.
- **Providers**: Claude Code is installed by the core itself (`managed-cli.ts`): `claude.exe` from
  Anthropic's release feed, its SHA-256 the manifest's, its Authenticode signature valid and
  Anthropic's; installs are locked by a file held shared with no one. A sign-in runs over pipes
  (`signin.ts`; Bun has no terminal on Windows): the page's address is read and the code written
  back. A login's token reaches its turn on fd 3 as elsewhere, written to the pipe's handle (Bun
  gives the handle on Windows). ACP registry agents: Python is `py -3`, npm packages run by a Node
  linked into their folder (npm's launchers are `.cmd`). Providers lists a provider whose only
  account is a CLI's signed-out own login, empty, so Add account reaches it (on the Mac too: a first
  run's Claude once its CLI was in had no section to sign in from).
- Checked on Windows Server 2025, the core built on Linux (`bun-windows-x64`): a fresh first run
  (the app installed and started the core, minted its credential, opened Setup), a swap to a newer
  core in 7 s with the brain copied aside, a new core that didn't serve put back ("The new core
  didn't start; the one before it runs"), a restart from Setup's name (graceful), the keeper back at
  the next launch after being killed; Git and Python installed from Setup; the clock extension
  added from Setup and running; a script with output, `switch event`, a replacement that ended the
  old run's job (its `sleep` children too) and a run that outlived the core; DPAPI sealing; backups'
  runner; Claude Code installed from Providers and a sign-in as far as Claude's login page and the
  code box (a wrong code: "Code not taken"). Not checked: an agent turn (no Claude login on the
  test machine); `backup.sh` itself, which needs a backups folder in `deploy.json` and its tools
  (as on a Mac of its own); taking another core's release as a host on Windows (ship.sh builds no
  Windows target).

### Installing and updating

- **The exe's identity** (`build.rs`'s `windows_resources`, `windows/icon.ico` from the desktop's
  `icon.iconset`): the app's icon as resource 1 (gpui gives it to every window and the taskbar), and
  a version resource naming the app and its version (`SWITCH_APP_NAME`, `SWITCH_APP_VERSION`); the
  manifest is gpui's own. `platform/instance.rs`: the app's id (`SWITCH_APP_ID`, `helpers::ID`) as
  its AppUserModelID (`set_app_identity`, the Start menu shortcut's), its title on the taskbar the
  app's name, the `switchboard://` scheme registered in HKCU only when the build names one
  (`SWITCH_APP_SCHEME`, as bundle.sh's), and the uninstall entry's version kept at the one running.
- **One copy per user** (`instance.rs`): the first copy owns a named pipe (`\\.\pipe\<id>.<user>`,
  made as its first instance); a second launch hands it its link, or nothing (the window comes
  forward, as the Dock's reopen), and exits. main.rs's link loop takes both.
- **Launch at login** (`local_windows.rs`, main.rs's `local` on Windows): the HKCU Run entry
  (named by the app's id) that opens the app, off when Startup apps turned it off; Updates'
  Automatic or Manual in `%APPDATA%\<id>\local.json` as on the Mac.
- **Installer** (`windows/switch.iss`, Inno Setup): one click (Install, its progress under the app's
  icon, `windows/setup/`, then the app opens), per user, no admin, the app's folder
  (`Switch.exe` and the core it carries, `core\` with `switch-keeper.exe`) in
  `%LOCALAPPDATA%\Programs\Switch`, a Start menu entry, an uninstaller (which stops the app first,
  and also takes the Run entry and the scheme), and Microsoft's WebView2 Evergreen bootstrapper run
  when the runtime is missing. Installing over a running app closes it (Restart Manager). The core runs from its installed
  copy (standalone.rs), never from the app's folder, so the folder can be swapped whole.
- **Updates** (`platform/update.rs`, its Windows side `update_windows.rs`): the same feed, holds and
  Settings as the Mac's. The release carries `update-windows.json` beside the Mac's update.json, the
  same fields signed by the same Ed25519 key over `switch-update-windows\n<version>\n<hash>\n<url>\n<sha256>`
  (so neither platform's manifest passes for the other's), naming `Switch-<version>-windows.zip`,
  the app's folder. It's downloaded, its sha256 checked, unpacked beside the folder
  (`Switch.update`), and its exe's Authenticode signer must be the running exe's (when that one is
  signed). Once the app quits, a PowerShell script moves the folder aside (`Switch.old`), the new one
  in (the uninstaller carried over), opens it, and keeps it once its record of the try is closed
  (`settle`) within two minutes; otherwise it stops it and puts the old folder back and opens it,
  which counts the try as failed. Its log: `%APPDATA%\<id>\update-swap.log`.
- **Release** (`.github/workflows/windows-release.yml`, `scripts/release-windows.sh`): release.sh,
  once the Mac's release is out, dispatches the public repo's workflow (on main, so its Rust cache
  is the next release's; it checks out the tag) and waits; on `windows-2025` it builds the core
  (`build-core.ts … bun-windows-x64`) and the app (`--locked`, release; CMake and the runner's
  LLVM for whisper.cpp; target and cargo's registry cached by the lockfile, saved once a build
  passes), at the short path `C:\sw\app` (the core's packages nest ~200 characters deep), signs
  every program in it that isn't signed yet (`Switch.exe`, `core\switch.exe`,
  `core\switch-keeper.exe`, and what the Cursor SDK carries unsigned: `cursorsandbox.exe`, `rg.exe`,
  tree-sitter's `.node` modules; Node's `node.exe` keeps its own) with Microsoft Artifact Signing
  (`windows/sign.ps1`), zips the folder, builds `Switch-Setup.exe` with Inno Setup signing it and the
  uninstaller inside it (ISCC's sign tool, the same script), checks every signature holds, and
  uploads both; then the
  core machine hashes the zip and signs `update-windows.json` with the feed's key (never on GitHub).
  Signing turns on once the repo's variable `ARTIFACT_SIGNING_PROFILE` is set, with
  `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` (`azure/login` with no subscription),
  `ARTIFACT_SIGNING_ENDPOINT` and `ARTIFACT_SIGNING_ACCOUNT` beside it (OIDC through the job's
  `release` environment: the federated credential's subject is
  `repo:zachsents/switch:environment:release`); until then it builds unsigned, and an unsigned app
  takes any update the feed's key signed (a signed one, from then on, only its own signer's).
