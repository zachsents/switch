"""Routine authorization and fresh verification codes, kept between local services."""

import email.utils
import re
import threading
import time

import mail
from server import app

_used = set()
_lock = threading.Lock()


LABEL = r"(?:verification|security|sign[ -]?in|log[ -]?in|one[ -]?time|authentication|confirmation|access|passcode)"


def verification_code(text):
    """One unambiguous code near an authentication label; never a general number search."""
    found = set()
    for pattern in (LABEL + r"\s+(?:code|password|pin)[^\d\n]{0,40}\s*(\d{4,8})\b",
                    r"\b(\d{4,8})\b[^\n]{0,40}" + LABEL + r"\s+(?:code|password|pin)",
                    r"\b(?:code|passcode|pin)\b[^\d\n]{0,20}(\d{4,8})\b"):
        found.update(re.findall(pattern, text, re.IGNORECASE))
    return next(iter(found)) if len(found) == 1 else None


def domain_of(site):
    """The domain a site's mail comes from: accounts.hetzner.com -> hetzner.com, a.foo.co.uk -> foo.co.uk."""
    labels = [label for label in site.lower().removeprefix("www.").split(".") if label]
    generic = len(labels) > 2 and len(labels[-1]) == 2 and labels[-2] in ("co", "com", "net", "org", "ac", "gov", "edu")
    return ".".join(labels[-3:] if generic else labels[-2:])


def from_site(address, domain):
    """Whether a From address is the site's own domain or one of its subdomains."""
    host = address.rpartition("@")[2].lower()
    return host == domain or host.endswith("." + domain)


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
    query = f"from:{domain if domain else sender} after:{int(since / 1000)}"
    matches = []
    for acct in chosen:
        address = acct.address.lower()
        # A filter may file codes straight into Trash or Spam; the sender, recipient and DKIM checks below still hold.
        try:
            listed = acct.get("messages", q=query, maxResults=5, includeSpamTrash="true").get("messages", [])
        except Exception:
            continue
        for mid in [m["id"] for m in listed]:
            if (address, mid) in _used:
                continue
            m = acct.get(f"messages/{mid}", format="full")
            at = int(m.get("internalDate", 0))
            if not since <= at <= time.time() * 1000:
                continue
            headers = m.get("payload", {}).get("headers", [])
            header = lambda name, headers=headers: mail.header(headers, name)
            frm = email.utils.parseaddr(header("From"))[1].lower()
            if (domain and not from_site(frm, domain)) or (not domain and frm != sender.lower()):
                continue
            recipients = [a.lower() for _, a in email.utils.getaddresses([header("To"), header("Delivered-To")])]
            if address not in recipients and not (account and account.lower() in recipients):
                continue
            if not re.search(r"(?:dkim|dmarc)=pass\b", header("Authentication-Results"), re.IGNORECASE):
                continue
            text = header("Subject") + "\n" + mail.text_of(m.get("payload", {}))
            if service and service.lower() not in text.lower():
                continue
            code = verification_code(text)
            if code:
                matches.append((at, address, mid, code))
    with _lock:
        fresh = sorted((m for m in matches if (m[1], m[2]) not in _used), reverse=True)
        if not fresh:
            return {"found": False}
        _, address, mid, code = fresh[0]
        _used.add((address, mid))
    return {"found": True, "code": code}


# Only authenticated app/extension requests can reach code contents; agent tool discovery omits it.
def register():
    """Hide the private transport from model discovery before serving any calls."""
    app._tools["authentication_code"][0]["_meta"] = {"ui": {"visibility": ["app"]}}
