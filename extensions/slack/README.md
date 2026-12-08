# slack

Slack for Switch, in any number of workspaces, each through a Slack app of the user's own there.

- **Connect** (`slack_connect`, Switch's Connect for the `slack` session): make the app from
  `app-manifest.json` (Slack's create-from-manifest link, picking the workspace), generate an
  App-Level Token with `connections:write`, install it, and give both tokens: pasted on the sealed
  card it opens, or from files on its machine (`token_files`, read once and deleted). Tokens stay
  in `workspaces.json` in its folder, readable by its owner alone. Another workspace is another app.
- **Live**: each workspace's Socket Mode connection pushes every message the user can see
  (channels, private channels, DMs, group DMs, thread replies) the moment it's posted. Each lands
  once as a `slack.message` record in `comms/slack`: who (by email when Slack has it, so Contacts
  resolves them), where, words with mentions by name, files, mention, link; `facts.wakes` on a DM,
  group DM or mention from someone else. A start or a dropped connection gets one catch-up read
  (Slack's search, from the last message heard); a planned refresh opens the next connection
  before the old one closes. No clock reads anything: the only timers are a liveness ping and the
  heartbeat (`slack.heartbeat`: `failing`, `behind_ms`, `live` per workspace).
- **Tools**: `read` (a conversation or thread), `search` (Slack's syntax, every workspace),
  `conversations`, `people`, `person`, `download` (into the blob store), `send` (messages, thread
  replies, files; `speaks`, once per key, read back), `approval` (the card that sends one),
  `react`, `edit`, `delete`, `mark` (read), `check` (catch up now), `workspaces`, `disconnect`.

Needs no Mac: it runs on any always-on machine.
