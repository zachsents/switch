# switch-ext-reader

Documents of any common kind in Switch's reader: a word's definition and a name's Wikipedia article a selection away, notable terms linked, follow-up questions each in a thread of its own, what those threads settle pinned to the passage as notes in the margin, found again wherever another document mentions the same term, and comments on passages in the margin, the user's and Switch's, each a thread to reply in and resolve.

Reads Switch's published pages, web articles, PDF, EPUB, DOCX, Markdown, plain text, CSV, code, and (on macOS) RTF, DOC and ODT. A PDF's bookmarks and an EPUB's contents come with its words (`content`'s `outline`), for the reader's contents. Definitions come from Wiktionary, summaries from Wikipedia, each kept with its document so none is fetched twice; a thread's answers from Switch itself (the kit's `Switch.ask`), a real turn in a side thread of the document's space, given the document and the passage: the space's chat knows of it but never shows it. That turn pins what it settles (a definition, an idea explained, a link) to the passage with `annotate`; a note is anchored by its quoted words and the words around them, so it survives small edits, and is matched to other documents by its term when they're read. A comment is anchored the same way; the user's are theirs to edit and delete, Switch's (its open, non-urgent questions on a page or plan; anything urgent is an ask) its own, and either resolves a thread or opens it again.

Each read whose words changed is kept as a version (the last 20), so `diff` shows what changed between two of them, or between any two sources or texts: lines compared as Markdown reads, a changed line's words marked within it.

A [Switch](https://github.com/zachsents/switch) extension, built on [switch-ext-kit](../../packages/kit).

## Tools

`open`, `documents`, `document`, `content`, `define`, `highlight`, `unhighlight`, `highlights`, `ask`, `threads`, `thread`, `annotate`, `notes`, `edit_note`, `delete_note`, `comment`, `comments`, `edit_comment`, `delete_comment`, `resolve`, `diff`, `changes`. Events: `reader.opened`, `reader.linked`, `reader.highlighted`, `reader.unhighlighted`, `reader.asked`, `reader.answered`, `reader.noted`, `reader.unnoted`, `reader.commented`, `reader.uncommented`, `reader.resolved`, `reader.looked_up`, `reader.heartbeat`.

## Widgets

`document` (a document: in a chat, a line that opens it; in its own window, the reader), `documents` (what's been opened) and `diff` (what changed between two versions: in a chat, a line with the words added and cut that opens it; in its own window, the changes, unchanged stretches folded, side by side when it's wide).

## Develop

```sh
bun install
bun run check
bun start   # serves MCP on stdio
```
