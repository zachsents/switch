"""Google Docs edited in place: the same document, its id, its link, its sharing and its history kept.

Dec 20 a one-line edit to a Doc this extension had uploaded was made by uploading a whole new copy and trashing the
original, which took the original's link away from the person who had it open. There was no way to change a Doc where it
stood. Now there is, as the drive part:

- `doc_read` reads a Doc as markdown-ish text: headings as `#`, numbered lists numbered as the Doc shows them (one list
  running on across headings keeps counting), bullets as `-`, nesting by indent; with its Drive `version`, which
  `doc_edit` takes as `if_version` so it never writes over edits made since that read.
- `doc_edit` changes it in place, two ways. `replacements` are exact text changes made with the Docs API's
  replaceAllText (collaboration-safe: it changes only the matched words, so someone typing elsewhere in the Doc loses
  nothing); each `old` must be found exactly once unless `all`, checked against the Doc's text before anything changes,
  and the batch is sent with the revision it was checked at (requiredRevisionId), so Google refuses it if the Doc moved
  in between. `markdown` rewrites the whole Doc from markdown (headings, numbered and bulleted lists, nesting), as Drive's
  own import does, through files.update on the same file id. It replaces everything, so it's for when the whole Doc is
  meant to change; with `if_version` it's refused when the Doc changed since that read.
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
from drive import HttpError, app, file_id_of, find_account, http

DOCS = "https://docs.googleapis.com/v1/documents"
UPLOAD = "https://www.googleapis.com/upload/drive/v3/files"
DOC_MIME = "application/vnd.google-apps.document"
META = "id,name,mimeType,trashed,version,modifiedTime,webViewLink,lastModifyingUser(emailAddress,displayName)"
NUMBERED = {"DECIMAL", "ZERO_DECIMAL", "UPPER_ALPHA", "ALPHA", "UPPER_ROMAN", "ROMAN"}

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
        raise ValueError(f"{f.get('name')} isn't a Google Doc ({f.get('mimeType')})")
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
            "version": f.get("version"), "revision": doc.get("revisionId"), "modified": f.get("modifiedTime"),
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


def doc_edit(ctx=None, file=None, replacements=None, markdown=None, if_version=None, account=None):
    acct = find_account(account)
    fid = file_id_of(file)
    if bool(replacements) == (markdown is not None):
        raise ValueError("give replacements (exact text changes) or markdown (the whole Doc), one of them")
    f = meta(acct, fid)
    if f.get("trashed"):
        raise ValueError(f"{f.get('name')} is in the trash: restore it first")
    if if_version is not None and str(if_version) != str(f.get("version")):
        raise ValueError(f"{f.get('name')} changed since version {if_version} (now {f.get('version')}, last by "
                         f"{(f.get('lastModifyingUser') or {}).get('emailAddress') or 'someone'} at {f.get('modifiedTime')}): "
                         "read it again (doc_read) and edit what's there now")
    if markdown is not None:
        if not markdown.strip():
            raise ValueError("markdown is empty: that would blank the Doc")
        put_markdown(acct, fid, nested(markdown))
        done = {"how": "rewritten from markdown in place (same id, link and sharing; the old text is in its version history)"}
    else:
        reps = [replacements] if isinstance(replacements, dict) else list(replacements)
        doc = docs_call(acct, "GET", fid)
        text = body_text(doc)
        requests = []
        for r in reps:
            old, new = r.get("old"), r.get("new")
            if not isinstance(old, str) or not old or not isinstance(new, str):
                raise ValueError("each replacement is {old, new}: old a non-empty string, new a string")
            if "\n" in old or "\n" in new:
                raise ValueError("a replacement changes words within a paragraph; for more, give the whole Doc as markdown")
            n = text.count(old)
            if n == 0:
                raise ValueError(f"not in the Doc: {old!r} (nothing was changed)")
            if n > 1 and not r.get("all"):
                raise ValueError(f"{old!r} is in the Doc {n} times: make it longer so it's found once, or say all (nothing was changed)")
            requests.append({"replaceAllText": {"containsText": {"text": old, "matchCase": True}, "replaceText": new}})
        got = docs_call(acct, "POST", f"{fid}:batchUpdate",
                        {"requests": requests, "writeControl": {"requiredRevisionId": doc["revisionId"]}})
        counts = [(rep.get("replaceAllText") or {}).get("occurrencesChanged", 0) for rep in got.get("replies", [])]
        done = {"how": "exact replacements in place (Docs replaceAllText)",
                "changed": [{"old": r["old"], "new": r["new"], "times": c} for r, c in zip(reps, counts)]}
    f2 = meta(acct, fid)
    out = view(acct, f2, docs_call(acct, "GET", fid)) | done
    app.emit("doc.edited", {"entity": f"drive-file:{fid}", "summary": f"{f2.get('name')} edited in place on {acct.address}'s Drive",
                            "facts": {"how": done["how"], "version": f2.get("version"), "link": out["link"]}},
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
    "them, bullets as -, nesting by indent; with its link, Drive version (doc_edit's if_version), who changed it last and when."),
    schema={"type": "object", "properties": {"file": FILE, "account": ACCOUNT}, "required": ["file"]}, read_only=True)
app.tool(doc_edit, name="doc_edit", description=(
    "Change a Google Doc this tool uploaded in place: same id, link, sharing and version history, never a copy. "
    "replacements: exact text changes within paragraphs (Docs replaceAllText, safe while someone else is typing in it); "
    "each old must be found exactly once (or all: true), checked first, and the change is refused if the Doc moved "
    "meanwhile. markdown: the whole Doc rewritten from markdown (headings, numbered and bulleted lists, nesting) on the "
    "same file; it replaces everything, so pass if_version from doc_read to be refused if anyone edited since. Answers "
    "the Doc as it reads afterwards (doc_read's text) to check."),
    schema={"type": "object", "properties": {
        "file": FILE,
        "replacements": {"type": "array", "items": {"type": "object", "properties": {
            "old": {"type": "string", "description": "Words in the Doc, exactly (case too), within one paragraph."},
            "new": {"type": "string", "description": "What they become (empty to delete them)."},
            "all": {"type": "boolean", "description": "Change every place it's found (default: it must be found once)."}},
            "required": ["old", "new"]}, "description": "Exact text changes, made together."},
        "markdown": {"type": "string", "description": "Or the whole Doc's new content, as markdown."},
        "if_version": {"type": "string", "description": "The version doc_read gave: refused if the Doc changed since."},
        "account": ACCOUNT}, "required": ["file"]})
app.tool(restore, name="restore", description=(
    "Take a file this tool uploaded out of the Drive's trash, at the same id and link (its link sharing stays off; share turns it on)."),
    schema={"type": "object", "properties": {"file": FILE, "account": ACCOUNT}, "required": ["file"]})
