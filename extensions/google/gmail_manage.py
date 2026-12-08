"""Gmail's mailbox, kept: labels (list, create, apply, remove), archive, read and unread, stars, trash and back, and
filters (list, create, delete). Each tool takes one or many (ids, a search, names, filters), so its batch is itself.

Needs gmail.modify (filters: gmail.settings.basic too), asked for in the same consent as the rest. Nothing here deletes
for good: trash is Gmail's own, undone with untrash for 30 days; a permanent delete is the user's alone, in Gmail.
What changes comes back through the mailbox's history as label changes, so gmail-message entities follow.
"""

import gmail_files
import mail
from mail import MODIFY_SCOPE, SETTINGS_SCOPE, HttpError, app

MAX = 1000
"""The most messages one call changes (batchModify's own limit)."""

SELECT = {
    "account": {"type": "string", "description": "The account (its address). Optional when ids are gmail-message entities."},
    "ids": {"type": "array", "items": {"type": "string"}, "description": "Messages: their ids, gmail-message entities or Gmail links."},
    "id": {"type": "string", "description": "One message, as in ids."},
    "query": {"type": "string", "description": "Or every message a Gmail search finds (in:inbox from:x older_than:30d), up to limit."},
    "limit": {"type": "integer", "description": f"With query: how many at most (default 100, at most {MAX})."},
    "threads": {"type": "boolean", "description": "Act on each message's whole conversation, as Gmail does (default true)."},
}


def account_for(args, scope):
    """The account a call is for, with the scope it needs, or why not."""
    address = args.get("account")
    if not address:
        given = [v for v in [args.get("id"), *(args.get("ids") or [])] if v]
        found = {gmail_files.target({"id": v})[2] for v in given} - {None}
        if len(found) == 1:
            address = found.pop()
    if not address:
        connected = [a for a in mail.accounts.values() if a.connected]
        if len(connected) != 1:
            raise ValueError(f"say which account ({', '.join(sorted(mail.accounts)) or 'none connected'})")
        address = connected[0].address
    acct = mail.find_account(address)
    if not acct.can(scope):
        raise ValueError(f"{acct.address} hasn't granted {scope.rsplit('/', 1)[-1]} yet: connect it again "
                         f"(google_gmail_connect with address {acct.address})")
    return acct


def chosen(acct, args, trashed=False):
    """The message ids a call names: ids (or id), or what query finds; with threads (the default), every message of
    their conversations."""
    ids = [gmail_files.target({"id": v})[0] for v in [args.get("id"), *(args.get("ids") or [])] if v]
    if args.get("query"):
        limit = max(1, min(MAX, int(args.get("limit") or 100)))
        ids += search(acct, args["query"], limit, trashed)
    ids = list(dict.fromkeys(ids))
    if not ids:
        raise ValueError("say which messages: ids (or id), or a query")
    if args.get("threads", True):
        threads = list(dict.fromkeys(acct.get(f"messages/{i}", format="minimal")["threadId"] for i in ids))
        ids = list(dict.fromkeys(m["id"] for t in threads for m in acct.get(f"threads/{t}", format="minimal").get("messages", [])
                                 if trashed or "TRASH" not in m.get("labelIds", [])))
    if len(ids) > MAX:
        raise ValueError(f"that's {len(ids)} messages: at most {MAX} at once")
    return ids


def search(acct, q, limit, trashed=False):
    ids, page = [], None
    while len(ids) < limit:
        res = acct.get("messages", q=q, maxResults=min(500, limit - len(ids)), pageToken=page,
                       includeSpamTrash="true" if trashed else None)
        ids += [m["id"] for m in res.get("messages", [])]
        page = res.get("nextPageToken")
        if not page:
            break
    return ids


# Labels


def labels_of(acct):
    return acct.get("labels").get("labels", [])


def label_ids(acct, names, create=False):
    """Label ids by name (or id; Gmail's own by their names too, like INBOX, STARRED, IMPORTANT); with create, a user
    label that isn't there yet is made."""
    have = labels_of(acct)
    by = {lab["name"].lower(): lab["id"] for lab in have} | {lab["id"].lower(): lab["id"] for lab in have}
    out, missing = [], []
    for name in names or []:
        found = by.get(str(name).lower())
        if found:
            out.append(found)
        elif create:
            out.append(acct.post("labels", {"name": name, "labelListVisibility": "labelShow",
                                            "messageListVisibility": "show"})["id"])
        else:
            missing.append(name)
    if missing:
        raise ValueError(f"no label {', '.join(map(str, missing))} in {acct.address} (create: true makes it)")
    return out


def modify(acct, ids, add=(), remove=()):
    """Labels added and removed on every message, a thousand at a time."""
    for start in range(0, len(ids), MAX):
        acct.post("messages/batchModify", {"ids": ids[start:start + MAX], "addLabelIds": list(add), "removeLabelIds": list(remove)})
    return {"account": acct.address, "messages": len(ids), **({"added": list(add)} if add else {}),
            **({"removed": list(remove)} if remove else {})}


@app.tool(name="gmail_labels", read_only=True, schema={"type": "object", "properties": {
    "account": {"type": "string", "description": "One account; else every connected one."}}},
    description="Gmail's labels: each account's, its own and Gmail's (INBOX, STARRED...), with id, name and type.")
def gmail_labels(account=None):
    targets = [mail.find_account(account)] if account else [a for a in mail.accounts.values() if a.connected]
    return {a.address: sorted(({"id": lab["id"], "name": lab["name"], "type": lab.get("type")} for lab in labels_of(a)),
                              key=lambda lab: (lab["type"] != "user", lab["name"].lower()))
            for a in targets}


@app.tool(name="gmail_label_create", schema={"type": "object", "required": ["account", "names"], "properties": {
    "account": {"type": "string"},
    "names": {"type": "array", "items": {"type": "string"}, "description": "Each label's name; a/b nests b under a."}}},
    description="Make Gmail labels in an account (one or many). One already there is left as it is.")
def gmail_label_create(account, names):
    acct = account_for({"account": account}, MODIFY_SCOPE)
    have = {lab["name"].lower(): lab["id"] for lab in labels_of(acct)}
    made, existing = {}, {}
    for name in names:
        if name.lower() in have:
            existing[name] = have[name.lower()]
            continue
        made[name] = acct.post("labels", {"name": name, "labelListVisibility": "labelShow", "messageListVisibility": "show"})["id"]
    return {"account": acct.address, "made": made, "existing": existing}


@app.tool(name="gmail_label", schema={"type": "object", "properties": {
    **SELECT,
    "add": {"type": "array", "items": {"type": "string"}, "description": "Labels to put on, by name or id."},
    "remove": {"type": "array", "items": {"type": "string"}, "description": "Labels to take off, by name or id."},
    "create": {"type": "boolean", "description": "Make an add label that isn't there yet."}}},
    description="Put labels on messages and take labels off (one or many: ids, or a search). Gmail's own count too: "
                "add INBOX moves back to the inbox, remove UNREAD marks read.")
def gmail_label(**args):
    acct = account_for(args, MODIFY_SCOPE)
    add = label_ids(acct, args.get("add"), create=bool(args.get("create")))
    remove = label_ids(acct, args.get("remove"))
    if not add and not remove:
        raise ValueError("say which labels: add, remove or both")
    return modify(acct, chosen(acct, args), add, remove)


@app.tool(name="gmail_archive", schema={"type": "object", "properties": {
    **SELECT, "undo": {"type": "boolean", "description": "Move back to the inbox instead."}}},
    description="Archive messages (one or many: ids, or a search, like in:inbox older_than:30d): out of the inbox, kept in All Mail.")
def gmail_archive(undo=False, **args):
    acct = account_for(args, MODIFY_SCOPE)
    ids = chosen(acct, args)
    return modify(acct, ids, add=["INBOX"]) if undo else modify(acct, ids, remove=["INBOX"])


@app.tool(name="gmail_mark", schema={"type": "object", "required": ["read"], "properties": {
    **SELECT, "read": {"type": "boolean", "description": "true marks read, false unread."}}},
    description="Mark messages read or unread (one or many: ids, or a search).")
def gmail_mark(read, **args):
    acct = account_for(args, MODIFY_SCOPE)
    ids = chosen(acct, args)
    return modify(acct, ids, remove=["UNREAD"]) if read else modify(acct, ids, add=["UNREAD"])


@app.tool(name="gmail_star", schema={"type": "object", "properties": {
    **SELECT, "starred": {"type": "boolean", "description": "false takes the star off (default true)."},
    "threads": {"type": "boolean", "description": "Star every message of each conversation (default false: the ones named)."}}},
    description="Star messages, or take their stars off (one or many: ids, or a search).")
def gmail_star(starred=True, **args):
    acct = account_for(args, MODIFY_SCOPE)
    ids = chosen(acct, {**args, "threads": bool(args.get("threads"))})
    return modify(acct, ids, add=["STARRED"]) if starred else modify(acct, ids, remove=["STARRED"])


def trash_each(acct, ids, untrash=False):
    done, failed = [], []
    for i in ids:
        try:
            acct.post(f"messages/{i}/{'untrash' if untrash else 'trash'}", {})
            done.append(i)
        except HttpError as e:
            failed.append({"id": i, "error": str(e)[:160]})
    return done, {"account": acct.address, "messages": len(done), **({"failed": failed} if failed else {})}


def back_in_inbox(was, labels):
    """Whether an untrashed message goes back in the inbox, as Gmail's own Move to Inbox does: yes, unless it's known
    to have been archived when it was trashed, or it's one the user sent or a draft (never in the inbox to begin with)."""
    if was is not None:
        return was
    return not ({"SENT", "DRAFT", "CHAT"} & set(labels))


@app.tool(name="gmail_trash", schema={"type": "object", "properties": SELECT},
    description="Move messages to Gmail's Trash (one or many: ids, or a search); gmail_untrash brings them back for "
                "30 days, to the inbox when they were in it. Nothing is deleted for good here.")
def gmail_trash(**args):
    acct = account_for(args, MODIFY_SCOPE)
    ids = chosen(acct, args)
    mail.note_trashed(acct.address, {i: "INBOX" in acct.get(f"messages/{i}", format="minimal").get("labelIds", [])
                                     for i in ids})
    return trash_each(acct, ids)[1]


@app.tool(name="gmail_untrash", schema={"type": "object", "properties": SELECT},
    description="Bring messages back out of Gmail's Trash (one or many: ids, or a search, which looks in the Trash too), "
                "where they were: back in the inbox, as Gmail's Move to Inbox does, unless they'd been archived before "
                "they were trashed (or are ones the user sent).")
def gmail_untrash(**args):
    acct = account_for(args, MODIFY_SCOPE)
    ids = chosen(acct, args, trashed=True)
    labels = {i: acct.get(f"messages/{i}", format="minimal").get("labelIds", []) for i in ids}
    if args.get("threads", True):
        ids = [i for i in ids if "TRASH" in labels[i]] or ids
    done, result = trash_each(acct, ids, untrash=True)
    was = mail.take_trashed(acct.address, done)
    inbox = [i for i in done if back_in_inbox(was[i], labels[i])]
    if inbox:
        modify(acct, inbox, add=["INBOX"])
    return {**result, "to_inbox": len(inbox), "archived": len(done) - len(inbox)}


# Filters

FILTER = {"type": "object", "properties": {
    "from": {"type": "string"}, "to": {"type": "string"}, "subject": {"type": "string"},
    "query": {"type": "string", "description": "Gmail search words it matches (has the words)."},
    "negated_query": {"type": "string", "description": "Words it doesn't have."},
    "has_attachment": {"type": "boolean"},
    "add": {"type": "array", "items": {"type": "string"}, "description": "Labels to put on, by name or id."},
    "remove": {"type": "array", "items": {"type": "string"}, "description": "Labels to take off, by name or id."},
    "create": {"type": "boolean", "description": "Make an add label that isn't there yet."},
    "archive": {"type": "boolean", "description": "Skip the inbox."},
    "mark_read": {"type": "boolean"},
    "star": {"type": "boolean"},
    "trash": {"type": "boolean"},
    "never_spam": {"type": "boolean"},
    "important": {"type": "boolean", "description": "true always marks important, false never."}}}


def shown(acct, f, names=None):
    names = names or {lab["id"]: lab["name"] for lab in labels_of(acct)}
    action = f.get("action", {})
    return {"id": f["id"], "criteria": f.get("criteria", {}),
            "add": [names.get(i, i) for i in action.get("addLabelIds", [])],
            "remove": [names.get(i, i) for i in action.get("removeLabelIds", [])]}


@app.tool(name="gmail_filters", read_only=True, schema={"type": "object", "properties": {
    "account": {"type": "string", "description": "One account; else every connected one that granted filters."}}},
    description="Gmail's filters: each one's id, what it matches and the labels it puts on and takes off (INBOX off is archive).")
def gmail_filters(account=None):
    targets = [account_for({"account": account}, SETTINGS_SCOPE)] if account else \
        [a for a in mail.accounts.values() if a.connected and a.can(SETTINGS_SCOPE)]
    out = {}
    for acct in targets:
        names = {lab["id"]: lab["name"] for lab in labels_of(acct)}
        out[acct.address] = [shown(acct, f, names) for f in acct.get("settings/filters").get("filter", [])]
    return out


@app.tool(name="gmail_filter_create", schema={"type": "object", "required": ["account", "filters"], "properties": {
    "account": {"type": "string"}, "filters": {"type": "array", "items": FILTER, "description": "One or many."}}},
    description="Make Gmail filters for mail that comes from now on (one or many): each matches from, to, subject, "
                "words or attachments, and labels, archives, marks read, stars, trashes or keeps out of spam. "
                "gmail_label or gmail_archive does the same to mail already there.")
def gmail_filter_create(account, filters):
    acct = account_for({"account": account}, SETTINGS_SCOPE)
    if not acct.can(MODIFY_SCOPE) and any(f.get("create") for f in filters):
        raise ValueError(f"{acct.address} hasn't granted gmail.modify yet, which making a label needs")
    made, failed = [], []
    for f in filters:
        criteria = {k2: f[k] for k, k2 in (("from", "from"), ("to", "to"), ("subject", "subject"), ("query", "query"),
                                            ("negated_query", "negatedQuery"), ("has_attachment", "hasAttachment")) if f.get(k)}
        if not criteria:
            failed.append({"filter": f, "error": "matches nothing: give from, to, subject, query or has_attachment"})
            continue
        add = label_ids(acct, f.get("add"), create=bool(f.get("create")))
        remove = label_ids(acct, f.get("remove"))
        for flag, label, on in (("archive", "INBOX", False), ("mark_read", "UNREAD", False), ("star", "STARRED", True),
                                ("trash", "TRASH", True), ("never_spam", "SPAM", False)):
            if f.get(flag):
                (add if on else remove).append(label)
        if f.get("important") is True:
            add.append("IMPORTANT")
        elif f.get("important") is False:
            remove.append("IMPORTANT")
        if not add and not remove:
            failed.append({"filter": f, "error": "does nothing: give labels to add or remove, or archive, mark_read, star..."})
            continue
        try:
            made.append(shown(acct, acct.post("settings/filters", {
                "criteria": criteria, "action": {**({"addLabelIds": add} if add else {}), **({"removeLabelIds": remove} if remove else {})}})))
        except HttpError as e:
            failed.append({"filter": f, "error": str(e)[:200]})
    return {"account": acct.address, "made": made, **({"failed": failed} if failed else {})}


@app.tool(name="gmail_filter_delete", schema={"type": "object", "required": ["account", "ids"], "properties": {
    "account": {"type": "string"}, "ids": {"type": "array", "items": {"type": "string"}, "description": "Filter ids (gmail_filters)."}}},
    description="Delete Gmail filters (one or many) by id. Mail they already sorted stays as it is.")
def gmail_filter_delete(account, ids):
    acct = account_for({"account": account}, SETTINGS_SCOPE)
    deleted, failed = [], []
    for i in ids:
        try:
            acct.delete(f"settings/filters/{i}")
            deleted.append(i)
        except HttpError as e:
            failed.append({"id": i, "error": str(e)[:160]})
    return {"account": acct.address, "deleted": deleted, **({"failed": failed} if failed else {})}


# Push


@app.tool(name="gmail_push", schema={"type": "object", "properties": {
    "project": {"type": "string", "description": "Set push up in this Google Cloud project (the OAuth client's): its topic and subscription made if they aren't there."},
    "topic": {"type": "string", "description": "The topic's name (default gmail)."},
    "subscription": {"type": "string", "description": "The pull subscription's name (default gmail-switch)."},
    "stop": {"type": "boolean", "description": "Turn push off: every watch stopped; mailboxes looked at every minute again."}}},
    description="How Gmail's push is: its topic and subscription, which account reads it, each mailbox's watch, the last "
                "notification and why it's failing if it is. With project, sets it up (Pub/Sub API on in it); stop turns it off.")
def gmail_push(project=None, topic=None, subscription=None, stop=False):
    import gmail_push as push
    if stop:
        return push.stop()
    if project:
        return push.setup(project, topic or "gmail", subscription or "gmail-switch")
    return push.status()
