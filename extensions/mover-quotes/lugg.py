"""Lugg's prices, from Lugg's own GraphQL API as its estimate page asks it, with the public token its web app ships.

Lugg prices by distance and labor time and the same any day: each vehicle's quote has a fare structure (base, per
mile, per labor minute) and two estimates, low and high, at the labor time most customers take (the range it shows).
Both are straight lines in labor minutes (its fees are a share of the subtotal plus flat ones), so the price at any
labor time is read off the line through them. Without one, a vehicle's price is Lugg's own low estimate.
"""
import json
import re
import threading
import urllib.error
import urllib.request

from sbmcp import Refused

API = "https://api.lugg.com/graphql"
SITE = "https://lugg.com"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
METERS_PER_MILE = 1609.344


class LuggError(Exception):
    pass


def _get(url, timeout=20):
    req = urllib.request.Request(url, headers={"user-agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", "replace")


def find_token(get=_get):
    """The bearer token Lugg's web app uses for guests (NEXT_PUBLIC_LUGG_TOKEN in one of its scripts)."""
    html = get(f"{SITE}/estimate")
    chunks = sorted(set(re.findall(r'/_next/static/chunks/[^"\\]+?\.js(?:\?[^"\\]*)?', html)))
    for chunk in chunks:
        try:
            js = get(SITE + chunk)
        except (urllib.error.URLError, OSError):
            continue
        m = re.search(r'NEXT_PUBLIC_LUGG_TOKEN:"([^"]+)"', js)
        if m:
            return m.group(1)
    raise LuggError(f"Lugg's site changed: no guest token in its estimate page's {len(chunks)} scripts")


PARTS = "{ total subtotal laborDuration travelDistance adjustments { name amount } }"
AUTOCOMPLETE = "query A($search: String!) { autocompleteLocations(search: $search) { id title subtitle } }"
LOCATION = "query B($id: ID!) { location(autocompleteId: $id) { id name coordinates address { locality region postalCode } } }"
QUOTES = ("mutation CreateQuotes($input: CreateQuotesInput!) { createQuotes(input: $input) { errors quotes { id displayRange "
          "displayText travelDistance travelDuration productObj { slug name longName crewSize description maximumItemWeight } "
          "fareStructure { base perMile perMinuteLabor perStop includedMiles } fareEstimate { isFixed low " + PARTS + " high " + PARTS
          + " } availability { timeZone today lastDate } } } }")


class Lugg:
    def __init__(self, post=None, get=_get):
        self._token = None
        self._lock = threading.Lock()
        self._get = get
        self._post = post or self._http

    def _http(self, body, token):
        req = urllib.request.Request(API, data=json.dumps(body).encode(), headers={
            "content-type": "application/json", "accept": "application/vnd.lugg+json; version=2",
            "authorization": f"Bearer {token}", "user-agent": UA, "origin": SITE, "referer": SITE + "/"})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            return e.code, None

    def gql(self, query, variables):
        for attempt in (0, 1):
            with self._lock:
                if self._token is None or attempt:
                    self._token = find_token(self._get)
                token = self._token
            status, body = self._post({"query": query, "variables": variables}, token)
            if status == 401 and not attempt:
                continue
            if status != 200 or body is None:
                raise LuggError(f"Lugg's API answered {status}")
            if body.get("errors"):
                raise LuggError("Lugg's API: " + "; ".join(str(e.get("message")) for e in body["errors"])[:300])
            return body["data"]
        raise LuggError("Lugg's API refused its guest token")

    def location(self, address):
        hits = self.gql(AUTOCOMPLETE, {"search": address})["autocompleteLocations"] or []
        if not hits:
            raise Refused(f'Lugg found no place for "{address}"')
        loc = self.gql(LOCATION, {"id": hits[0]["id"]})["location"]
        if not loc:
            raise LuggError(f'Lugg couldn\'t place "{address}"')
        return loc

    def quotes(self, pickup, dropoff):
        """Every Lugg vehicle's quote for the route: Lugg's own answer, as it comes."""
        stops = []
        for where in (pickup, dropoff):
            loc = self.location(where["address"])
            stop = {"locationId": loc["id"]}
            if where.get("elevator"):
                stop["elevator"] = True
            if where.get("stairs"):
                stop["floor"] = str(int(where["stairs"]) + 1)
            stops.append((loc, stop))
        data = self.gql(QUOTES, {"input": {"route": [s for _, s in stops]}})["createQuotes"]
        if data.get("errors"):
            raise LuggError("Lugg: " + "; ".join(map(str, data["errors"]))[:300])
        return {"pickup": stops[0][0], "dropoff": stops[1][0], "quotes": data.get("quotes") or []}


def at_labor(quote, minutes):
    """A quote's price in dollars at `minutes` of labor, on the line through its low and high estimates."""
    low, high = quote["fareEstimate"]["low"], quote["fareEstimate"]["high"]
    lo_min, hi_min = low["laborDuration"] / 60, high["laborDuration"] / 60
    if hi_min == lo_min:
        per = quote["fareStructure"]["perMinuteLabor"]
    else:
        per = (high["total"] - low["total"]) / (hi_min - lo_min)
    return round((low["total"] + per * (minutes - lo_min)) / 100, 2)


def rows(answer, labor_minutes=None, date=None):
    """Lugg's answer as one row per vehicle, in dollars: at `labor_minutes` of labor, else Lugg's own low estimate."""
    out = []
    for q in answer["quotes"]:
        p, e = q["productObj"], q["fareEstimate"]
        avail = q.get("availability") or {}
        row = {
            "service": "Lugg", "vehicle": re.sub(r"^Lugg\s+", "", p["name"] or p["slug"]), "slug": p["slug"], "crew": p.get("crewSize"),
            "helper": (p.get("crewSize") or 1) > 1,
            "price": at_labor(q, labor_minutes) if labor_minutes else round(e["low"]["total"] / 100, 2),
            "low": round(e["low"]["total"] / 100, 2), "high": round(e["high"]["total"] / 100, 2),
            "typical_labor_minutes": [round(e["low"]["laborDuration"] / 60), round(e["high"]["laborDuration"] / 60)],
            "basis": (f"at {labor_minutes:g} min of labor" if labor_minutes else
                      f"Lugg's low estimate, {round(e['low']['laborDuration'] / 60)} min of labor")
            + f"; most pay {q.get('displayRange')}",
            "per_labor_minute": round(q["fareStructure"]["perMinuteLabor"] / 100, 2),
            "miles": round((q.get("travelDistance") or 0) / METERS_PER_MILE, 1),
            "description": p.get("description"),
        }
        if date and avail.get("lastDate") and date > avail["lastDate"]:
            row["note"] = f"Lugg books only through {avail['lastDate']}"
        out.append(row)
    return out
