# switch-ext-texts

Every text both ways, and sends that report delivered and read.

A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`, a Switchboard appendage) that Switch runs through
[switch-ext-kit](../../packages/kit)'s shim. Its messages carry who sent them, for Switch's inbox and Contacts.

A tapback put on a message or taken off, by either side, is `texts.reaction`: `data.reaction` says which message it's on
(`message`, `conversation`), its `emoji` and whether it was `removed`, `data.facts` the message's words. It shows on that message in
the inbox's thread and is never a message itself. The first run records the last 3 days' (`REACTIONS_BACK_S`).

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/texts`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it
on the first machine with what it needs (`messages`).

## Setup

Runs on a Mac signed in to Messages, which must provide `messages`. Its process needs Full Disk Access to read Messages' database.

Its heartbeat fails (`sync`) once chat.db has had no new message for 24 h (`TEXTS_STALE_S`), naming the cause when
identityservicesd shows the Mac's iMessage registration lapsed: signed out, texts reach the user's other devices but not this one.

It also fails (`forwarding`) when SMS and RCS texts stop arriving while iMessage still does: they reach this Mac only through the user's iPhone (Text Message Forwarding), so a quiet forwarder blinds every watch of an SMS or RCS thread without chat.db ever going stale as a whole.

A Mac that runs out of memory pauses its apps, Messages too, and with nobody there to resume them they stay paused. It's resumed
before it's asked to send anything (`paused.py`); if it stays paused, the send fails and says so, with nothing left in it to go out later.
