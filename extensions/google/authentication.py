"""Routine authorization and fresh verification codes, kept between local services."""

import email.utils
import re
import threading
import time

import mail
from server import app

_used = set()
_lock = threading.Lock()


LABEL = r"(?:verification|verify|security|sign[ -]?in|log[ -]?in|one[ -]?time|authentication|confirmation|access|passcode)"
DIGITS = r"(\d{4,8})"


def verification_code(text):
    """One unambiguous code near an authentication label, or alone on its own line of a message about one; never a
    general number search. The gap between a label and its code may cross lines (an HTML mail puts the code in a
    block of its own under "your code:") but never another number."""
    near = set()
    # After its label on the same line, or alone on a line of its own a few lines under it.
    after = r"(?:[^\d\n]{0,60}?" + DIGITS + r"\b|[^\d]{0,100}?\n[ \t\u00a0]*" + DIGITS + r"[ \t\u00a0]*$)"
    for pattern in (LABEL + r"\s+(?:code|password|pin)" + after,
                    r"\b" + DIGITS + r"\b[^\n]{0,40}" + LABEL + r"\s+(?:code|password|pin)",
                    r"\b(?:code|passcode|pin|otp)\b" + after,
                    r"\b" + DIGITS + r"\b\s+is your\b"):
        for found in re.findall(pattern, text, re.IGNORECASE | re.MULTILINE):
            near.update(c for c in (found if isinstance(found, tuple) else (found,)) if c)
    alone = set(re.findall(r"^[ \t\u00a0]*" + DIGITS + r"[ \t\u00a0]*$", text, re.MULTILINE))
    if not re.search(LABEL + r"\s+(?:code|password|pin)|\b(?:code|passcode|otp)\b", text, re.IGNORECASE):
        alone = set()
    for found in (near & alone, near, alone):
        if len(found) == 1:
            return next(iter(found))
    return None


BLOCK = re.compile(r"(?i)<br\s*/?>|</?(?:p|div|tr|td|th|table|tbody|h[1-6]|li|ul|ol|center|blockquote|section|header|footer)\b[^>]*>")


def code_texts(payload):
    """The texts a code may be found in, in order: the plain part, then the HTML with every block on its own line
    (mail.text_of keeps a table's cells on one line, gluing a code to the words around it)."""
    import base64
    import html as markup

    def walk(p):
        yield p
        for c in p.get("parts", []):
            yield from walk(c)

    def decode(p):
        data = p.get("body", {}).get("data")
        text = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4)).decode(errors="replace") if data else ""
        # Mail's lines end in CRLF, HTML's too: a \r left after a code hides that it's alone on its line.
        return text.replace("\r\n", "\n").replace("\r", "\n")

    parts = list(walk(payload))
    plain = "\n".join(decode(p) for p in parts if p.get("mimeType") == "text/plain")
    rich = "\n".join(decode(p) for p in parts if p.get("mimeType") == "text/html")
    rich = re.sub(r"(?is)<(script|style|head|title)\b.*?</\1>", "", rich)
    rich = re.sub(r"(?s)<!--.*?-->", "", rich)
    rich = markup.unescape(re.sub(r"<[^>]+>", "", BLOCK.sub("\n", rich)))
    rich = re.sub(r"[ \t\u00a0\u200b\u200c\u034f\ufeff]+", " ", rich)
    rich = re.sub(r"\n\s*\n+", "\n", rich).strip()
    return [t for t in (plain, rich) if t.strip()]


def authenticated(headers):
    """Whether Gmail's own Authentication-Results (mx.google.com's, the first a message carries) passed DKIM or DMARC."""
    results = [h.get("value", "") for h in headers if h.get("name", "").lower() == "authentication-results"]
    ours = [r for r in results if r.strip().lower().startswith("mx.google.com")] or results[:1]
    return any(re.search(r"(?:dkim|dmarc)=pass\b", r, re.IGNORECASE) for r in ours)


def domain_of(site):
    """The domain a site's mail comes from: accounts.hetzner.com -> hetzner.com, a.foo.co.uk -> foo.co.uk, and a site given
    as its address (https://cloud.digitalocean.com/login) -> digitalocean.com."""
    host = re.sub(r"^[a-z][a-z0-9+.-]*://", "", site.strip().lower()).split("/")[0].split(":")[0]
    labels = [label for label in host.removeprefix("www.").split(".") if label]
    generic = len(labels) > 2 and len(labels[-1]) == 2 and labels[-2] in ("co", "com", "net", "org", "ac", "gov", "edu")
    return ".".join(labels[-3:] if generic else labels[-2:])


def from_site(address, domain):
    """Whether a From address is the site's own domain or one of its subdomains."""
    host = address.rpartition("@")[2].lower()
    return host == domain or host.endswith("." + domain)


# Sites whose codes come from another domain they belong to, by the site's domain: a portal one company runs under a
# name of its own. Public facts about services, never anyone's accounts.
SENDERS = {
    "documentportal.info": ("snappt.com",),  # Snappt's applicant document portal
}


def senders_of(domain):
    """The domains a site's codes may come from: its own, then those it's known to mail from."""
    return (domain, *SENDERS.get(domain, ()))


def names_site(texts, domain):
    """Whether a message names the site (its domain or a host under it) as a whole word: a code mailed for a portal from
    a domain not in SENDERS still says where it's for."""
    pattern = r"(?<![a-z0-9.-])(?:[a-z0-9-]+\.)*" + re.escape(domain) + r"(?!\.?[a-z0-9-])"
    return any(re.search(pattern, t, re.IGNORECASE) for t in texts)


@app.tool(name="authentication_code", read_only=True,
          description="Private authentication transport: a fresh code for a browser sign-in. Never call from a model or publish its result.",
          schema={"type": "object", "required": ["since"], "properties": {
              "account": {"type": "string"}, "sender": {"type": "string"}, "service": {"type": "string"},
              "site": {"type": "string"}, "since": {"type": "number"}}})
def authentication_code(account=None, sender=None, service=None, since=None, site=None):
    """The newest code a site (by its domain) or a declared sender mailed since `since`, in one account or every
    connected one, each message's code used once; reads without observation events."""
    if not isinstance(since, (int, float)) or not time.time() * 1000 - 600000 <= since <= time.time() * 1000:
        raise ValueError("Challenge expired")
    domain = domain_of(site) if site else None
    if domain is not None:
        if not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", domain):
            raise ValueError("A site is required")
    elif not sender or not service or not re.fullmatch(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}", sender) \
            or not re.fullmatch(r"[A-Za-z][A-Za-z0-9 .-]{1,79}", service):
        raise ValueError("A site, or a sender and service, are required")
    chosen = [mail.find_account(account)] if account else list(mail.accounts.values())
    # A site's mail by its domain, the domains it's known to mail from, or any mail naming it; a declared sender's alone.
    senders = senders_of(domain) if domain else ()
    wanted = "{" + " ".join([*(f"from:{d}" for d in senders), f'"{domain}"']) + "}" if domain else f"from:{sender}"
    query = f"{wanted} after:{int(since / 1000)}"
    matches = []
    # Why nothing came, in counts only (never a message's words or code), so a miss can be told apart from mail not yet here.
    checked = {"listed": 0, "used": 0, "time": 0, "sender": 0, "recipient": 0, "unauthenticated": 0, "service": 0,
               "no_code": 0, "failed": 0}
    for acct in chosen:
        address = acct.address.lower()
        # A filter may file codes straight into Trash or Spam; the sender, recipient and DKIM checks below still hold.
        try:
            listed = acct.get("messages", q=query, maxResults=5, includeSpamTrash="true").get("messages", [])
        except Exception:
            checked["failed"] += 1
            continue
        checked["listed"] += len(listed)
        for mid in [m["id"] for m in listed]:
            if (address, mid) in _used:
                checked["used"] += 1
                continue
            m = acct.get(f"messages/{mid}", format="full")
            at = int(m.get("internalDate", 0))
            if not since <= at <= time.time() * 1000:
                checked["time"] += 1
                continue
            headers = m.get("payload", {}).get("headers", [])
            header = lambda name, headers=headers: mail.header(headers, name)
            frm = email.utils.parseaddr(header("From"))[1].lower()
            texts = [header("Subject") + "\n" + t for t in code_texts(m.get("payload", {}))]
            # Its own or a known sender's first; one from elsewhere only when it names the site.
            rank = 0 if domain and any(from_site(frm, d) for d in senders) else 1
            if (domain and rank and not names_site(texts, domain)) or (not domain and frm != sender.lower()):
                checked["sender"] += 1
                continue
            recipients = [a.lower() for _, a in email.utils.getaddresses([header("To"), header("Delivered-To")])]
            if address not in recipients and not (account and account.lower() in recipients):
                checked["recipient"] += 1
                continue
            if not authenticated(headers):
                checked["unauthenticated"] += 1
                continue
            # The service may be named only by who it's from: its body can be a greeting and a code.
            if service and not any(service.lower() in t.lower() for t in (header("From"), *texts)):
                checked["service"] += 1
                continue
            code = next((c for c in map(verification_code, texts) if c), None)
            if code:
                matches.append((-rank, at, address, mid, code))
            else:
                checked["no_code"] += 1
    with _lock:
        fresh = sorted((m for m in matches if (m[2], m[3]) not in _used), reverse=True)
        if not fresh:
            return {"found": False, "checked": {k: v for k, v in checked.items() if v}}
        _, _, address, mid, code = fresh[0]
        _used.add((address, mid))
    return {"found": True, "code": code}


# Only authenticated app/extension requests can reach code contents; agent tool discovery omits it.
def register():
    """Hide the private transport from model discovery before serving any calls."""
    app._tools["authentication_code"][0]["_meta"] = {"ui": {"visibility": ["app"]}}
