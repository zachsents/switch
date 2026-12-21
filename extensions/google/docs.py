"""Google Docs edited in place: the same document, its id, its link, its sharing and its history kept.

Dec 20 a one-line edit to a Doc this extension had uploaded was made by uploading a whole new copy and trashing the
original, which took the original's link away from the person who had it open. There was no way to change a Doc where it
stood. Now there is, as the drive part:

- `doc_read` reads a Doc as markdown-ish text: headings as `#`, numbered lists numbered as the Doc shows them (one list
  running on across headings keeps counting), bullets as `-`, nesting by indent; with its Docs `revision`, which
  `doc_edit` takes as `if_revision` so it never writes over edits made since that read.
- `doc_edit` changes it in place, two ways. `replacements` are exact text changes made with the Docs API's
  replaceAllText (collaboration-safe: it changes only the matched words, so someone typing elsewhere in the Doc loses
  nothing); each `old` must be found exactly once unless `all`, checked against the Doc's text before anything changes,
  and the batch is sent with the revision the caller read (`if_revision`, else the one it was checked at) as
  requiredRevisionId, so Google itself refuses it if the Doc moved in between. `markdown` rewrites the whole Doc from
  markdown (headings, numbered and bulleted lists, nesting), as Drive's own import does, through files.update on the
  same file id. It replaces everything, so it needs `if_revision` and is refused when the Doc's revision now isn't that.

Why the Docs revision and not Drive's `version`: Dec 20 a live test showed Drive's version lagging seconds behind an
edit (6 just after one, 8 a moment later), so a collaborator's typing just before a rewrite passed the version check and
would have been written over. The Docs API's revisionId moves with every edit as it's made. Drive's media update has no
conditional write of its own, so the rewrite checks the revision the moment before it uploads: what's left is that one
round trip, where the old check left the whole lag.
- `restore` takes a file this tool uploaded out of the Drive's trash (its link stays off: share turns it on again).

Scope drive.file, as the rest of the drive part: only Docs this extension made (uploaded with convert) are reachable.
The Docs API must be enabled in the OAuth client's Cloud project (enable_apis docs).
"""

import json
import re
import urllib.error
import urllib.request

import drive
import refusals
import sbmcp
from drive import HttpError, app, file_id_of, find_account, http

DOCS = "https://docs.googleapis.com/v1/documents"
UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
DOC_MIME = "application/vnd.google-apps.document"
META = "id,name,mimeType,trashed,modifiedTime,webViewLink,lastModifyingUser(emailAddress,displayName)"
NUMBERED = {"DECIMAL", "ZERO_DECIMAL", "UPPER_ALPHA", "ALPHA", "UPPER_ROMAN", "ROMAN"}



class Moved(sbmcp.Refused):
    """The Doc changed since the revision the caller read: nothing was written. Read it again and edit what's there."""


def moved(f, read, now):
    who = (f.get("lastModifyingUser") or {}).get("emailAddress") or "someone"
    return Moved(f"{f.get('name')} changed since the revision you read ({read}; now {now}, last edit Drive shows by {who} "
                 f"at {f.get('modifiedTime')}): nothing was written. Read it again (doc_read) and edit what's there now")


app.event("doc.edited", "A Doc it put on a Drive was changed in place", stream="drive/files", kind="observation")


def docs_call(acct, method, path, body=None, params=None):
    try:
        return http(method, f"{DOCS}/{path}", acct.token(), body, params)
    except HttpError as e:
        e.account = acct.address
        raise


def meta(acct, fid):
    try:
        f = acct.call("GET", f"files/{fid}", fields=META, supportsAllDrives="true")
    except HttpError as e:
        if e.status == 404:
            raise refusals.NotFound(f"no Doc {fid} that I can reach on {acct.address}'s Drive: I only see files I "
                                    "uploaded myself (scope drive.file)") from None
        raise
    if f.get("mimeType") != DOC_MIME:
        raise sbmcp.Refused(f"{f.get('name')} isn't a Google Doc ({f.get('mimeType')})")
    return f


def text_of(paragraph):
    return "".join(e.get("textRun", {}).get("content", "") for e in paragraph.get("elements", []))


def blocks(content):
    """Every paragraph in a body, tables' cells included, in order."""
    for el in content or []:
        if "paragraph" in el:
            yield el
        for row in (el.get("table") or {}).get("tableRows", []):
            for cell in row.get("tableCells", []):
                yield from blocks(cell.get("content"))


def body_text(doc):
    return "".join(text_of(el["paragraph"]) for el in blocks(doc.get("body", {}).get("content")))


def render(doc):
    """The Doc as markdown-ish text, numbered as the Doc numbers it."""
    lists = doc.get("lists", {})
    counts = {}
    out = []
    for el in blocks(doc.get("body", {}).get("content")):
        p = el["paragraph"]
        words = text_of(p).rstrip("\n")
        style = p.get("paragraphStyle", {}).get("namedStyleType", "")
        bullet = p.get("bullet")
        if bullet:
            level = bullet.get("nestingLevel", 0)
            levels = lists.get(bullet.get("listId"), {}).get("listProperties", {}).get("nestingLevels", [])
            glyph = levels[level] if level < len(levels) else {}
            for k in [k for k in counts if k[0] == bullet.get("listId") and k[1] > level]:
                del counts[k]  # a deeper level starts again under each item
            key = (bullet.get("listId"), level)
            if glyph.get("glyphType") in NUMBERED:
                counts[key] = counts.get(key, glyph.get("startNumber", 1) - 1) + 1
                mark = f"{counts[key]}."
            else:
                mark = "-"
            out.append("    " * level + f"{mark} {words}")
        elif style.startswith("HEADING_"):
            out.append("#" * int(style.rsplit("_", 1)[1]) + " " + words)
        elif style == "TITLE":
            out.append("# " + words)
        else:
            out.append(words)
    return "\n".join(out).strip("\n")


def view(acct, f, doc):
    who = f.get("lastModifyingUser") or {}
    return {"file_id": f["id"], "name": f.get("name"), "account": acct.address,
            "link": f.get("webViewLink") or f"https://docs.google.com/document/d/{f['id']}/edit",
            "revision": doc.get("revisionId"), "modified": f.get("modifiedTime"),
            "modified_by": who.get("emailAddress") or who.get("displayName"), "text": render(doc)}


def doc_read(file=None, account=None):
    acct = find_account(account)
    fid = file_id_of(file)
    f = meta(acct, fid)
    return view(acct, f, docs_call(acct, "GET", fid))


def nested(markdown):
    """A sub-item indented 1 to 3 spaces nests under its item as markdown's rule for "12. " needs 4: it's given 4."""
    return re.sub(r"(?m)^ {1,3}(?=(?:[-*+]|\d+[.)])\s)", "    ", markdown)


def put_markdown(acct, fid, markdown):
    req = urllib.request.Request(f"{UPLOAD}/{fid}?uploadType=media&supportsAllDrives=true&fields={META}",
                                 data=markdown.encode(), method="PATCH",
                                 headers={"Authorization": f"Bearer {acct.token()}", "Content-Type": "text/markdown; charset=UTF-8",
                                          "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        err = HttpError(e.code, e.read().decode(errors="replace"))
        err.account = acct.address
        raise err from None


def doc_edit(ctx=None, file=None, replacements=None, markdown=None, if_revision=None, account=None):
    acct = find_account(account)
    fid = file_id_of(file)
    if bool(replacements) == (markdown is not None):
        raise sbmcp.Refused("give replacements (exact text changes) or markdown (the whole Doc), one of them")
    if markdown is not None and not markdown.strip():
        raise sbmcp.Refused("markdown is empty: that would blank the Doc")
    if markdown is not None and not if_revision:
        raise sbmcp.Refused("a markdown rewrite replaces the whole Doc: read it first (doc_read) and pass its revision as "
                            "if_revision, so it's refused if anyone edited since")
    f = meta(acct, fid)
    if f.get("trashed"):
        raise sbmcp.Refused(f"{f.get('name')} is in the trash: restore it first")
    doc = docs_call(acct, "GET", fid)
    if if_revision and str(if_revision) != doc.get("revisionId"):
        raise moved(f, if_revision, doc.get("revisionId"))
    if markdown is not None:
        put_markdown(acct, fid, nested(markdown))
        done = {"how": "rewritten from markdown in place (same id, link and sharing; the old text is in its version history)"}
    else:
        reps = [replacements] if isinstance(replacements, dict) else list(replacements)
        text = body_text(doc)
        requests = []
        for r in reps:
            old, new = r.get("old"), r.get("new")
            if not isinstance(old, str) or not old or not isinstance(new, str):
                raise sbmcp.Refused("each replacement is {old, new}: old a non-empty string, new a string")
            if "\n" in old or "\n" in new:
                raise sbmcp.Refused("a replacement changes words within a paragraph; for more, give the whole Doc as markdown")
            n = text.count(old)
            if n == 0:
                raise sbmcp.Refused(f"not in the Doc: {old!r} (nothing was changed)")
            if n > 1 and not r.get("all"):
                raise sbmcp.Refused(f"{old!r} is in the Doc {n} times: make it longer so it's found once, or say all (nothing was changed)")
            requests.append({"replaceAllText": {"containsText": {"text": old, "matchCase": True}, "replaceText": new}})
        required = str(if_revision) if if_revision else doc["revisionId"]
        try:
            got = docs_call(acct, "POST", f"{fid}:batchUpdate", {"requests": requests, "writeControl": {"requiredRevisionId": required}})
        except HttpError as e:
            if e.status == 400 and "revision" in (e.message or e.body or "").lower():
                raise moved(meta(acct, fid), required, "a later one") from None
            raise
        counts = [(rep.get("replaceAllText") or {}).get("occurrencesChanged", 0) for rep in got.get("replies", [])]
        done = {"how": "exact replacements in place (Docs replaceAllText)",
                "changed": [{"old": r["old"], "new": r["new"], "times": c} for r, c in zip(reps, counts)]}
    f2 = meta(acct, fid)
    out = view(acct, f2, docs_call(acct, "GET", fid)) | done
    app.emit("doc.edited", {"entity": f"drive-file:{fid}", "summary": f"{f2.get('name')} edited in place on {acct.address}'s Drive",
                            "facts": {"how": done["how"], "revision": out["revision"], "link": out["link"]}},
             about=[f"drive-file:{fid}", acct.entity])
    return out


def restore(file=None, account=None):
    acct = find_account(account)
    fid = file_id_of(file)
    drive.get_file(acct, fid)
    f = acct.call("PATCH", f"files/{fid}", {"trashed": False}, supportsAllDrives="true", fields=drive.FILE_FIELDS)
    if f.get("trashed"):
        raise RuntimeError(f"Drive still shows {f.get('name')} in the trash")
    facts = drive.describe(acct, f)
    drive.observe(acct, facts)
    return {k: facts[k] for k in ("file_id", "name", "link", "account", "shared")} | {
        "note": "Out of the trash at the same id and link. Its link sharing stays as trash left it (off): share turns it on."}


FILE = drive.FILE
ACCOUNT = drive.ACCOUNT

app.tool(doc_read, name="doc_read", description=(
    "Read a Google Doc this tool uploaded as markdown-ish text: headings as #, numbered lists numbered as the Doc shows "
    "them, bullets as -, nesting by indent; with its link, its revision (doc_edit's if_revision), who changed it last and when."),
    schema={"type": "object", "properties": {"file": FILE, "account": ACCOUNT}, "required": ["file"]}, read_only=True)
app.tool(doc_edit, name="doc_edit", description=(
    "Change a Google Doc this tool uploaded in place: same id, link, sharing and version history, never a copy. "
    "replacements: exact text changes within paragraphs (Docs replaceAllText, safe while someone else is typing in it); "
    "each old must be found exactly once (or all: true), checked first, and the change is refused if the Doc moved "
    "past if_revision (or past the revision checked). markdown: the whole Doc rewritten from markdown (headings, numbered "
    "and bulleted lists, nesting) on the same file; it replaces everything, so it needs if_revision from doc_read and is "
    "refused if anyone edited since. Answers the Doc as it reads afterwards (doc_read's text and new revision) to check."),
    schema={"type": "object", "properties": {
        "file": FILE,
        "replacements": {"type": "array", "items": {"type": "object", "properties": {
            "old": {"type": "string", "description": "Words in the Doc, exactly (case too), within one paragraph."},
            "new": {"type": "string", "description": "What they become (empty to delete them)."},
            "all": {"type": "boolean", "description": "Change every place it's found (default: it must be found once)."}},
            "required": ["old", "new"]}, "description": "Exact text changes, made together."},
        "markdown": {"type": "string", "description": "Or the whole Doc's new content, as markdown."},
        "if_revision": {"type": "string", "description": "The revision doc_read (or the last doc_edit) gave: refused if the "
                        "Doc changed since. Needed with markdown."},
        "account": ACCOUNT}, "required": ["file"]})
app.tool(restore, name="restore", description=(
    "Take a file this tool uploaded out of the Drive's trash, at the same id and link (its link sharing stays off; share turns it on)."),
    schema={"type": "object", "properties": {"file": FILE, "account": ACCOUNT}, "required": ["file"]})
