# Wispr Flow

Add **Wispr Flow** to a Switch space. Focus the text field and dictate using Flow as usual, or use Flow's Mac menu **Paste last transcript** after a successful dictation finishes. For an earlier passage, copy only the text you chose and paste it yourself. Pick **Wispr Flow** for dictation or **Selection** for ordinary selected text. This is user-declared provenance, not a verified transcript identifier. No audio, history, clipboard reader, global shortcuts or Flow account connection.

Edit with normal text shortcuts. Pick a destination, preview, then confirm (⌘Return for each step, Esc to edit). The entire field, not just a highlighted substring, is submitted. Up to 32,000 UTF-16 units. Before submission, edits live only in this widget. Clear can be undone until the next entry. Keep the widget open if offline; retry unconfirmed submissions unchanged to reuse their UUID. Editing makes a fresh request. No automatic resend.

- **Draft** saves a single private file on the extension host (0600, not encrypted). Open draft from an empty editor. Only an opened or just-saved revision can be replaced or deleted. Clear only clears the editor. Deleting the saved copy leaves the editor available to save again.
- **Notes** calls the existing Switch apps bridge, apps_notes_insert_draft, with the reviewed text, a source title and request_id. Always a new editable note, never the current note. No invented Flow link.
- **Switch** starts a Home side thread with the reviewed text as a request, not approval. Replies appear here. Normal Switch history and approvals apply. Only submit text intended as an instruction.

The agent can present compose. Only the widget calls the submission, restore and deletion tools. Lifecycle events contain no body or reply. No external scripts or network requests from the widget.

## Integration boundary

[Flow's Mac text insertion and recovery](https://docs.wisprflow.ai/articles/7971211038-fix-text-not-pasting-after-dictation) is the integration point. [Remote MCP](https://docs.wisprflow.ai/articles/9551372685-connect-an-mcp-client-to-wispr-flow-remote-mcp-server) covers Notetaker meetings with account-wide access, not a selected dictation handoff. A registered URL scheme isn't a documented transcript API. No direct transcript feed is assumed.

## Isolated verification

Use a clean host profile with an isolated Switch brain, extension directory and Notes store. Dictate a new benign phrase into the widget. Verify preview, edit, undo, cancellation and no routed event before confirmation. Save and reopen, test conflicting saves from another view, then delete. Confirm a new Notes draft; repeat the identical UUID after a simulated dropped reply and check for one insertion. Check a harmless Switch question and its reply. Inspect event and error records for unintended text. Compare a manually pasted Selection with the Flow route. Never replay an unknown last transcript.
