"""mover-quotes' tests: its parsing and pricing against recorded answers, both services faked."""
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ["SB_HOME"] = tempfile.mkdtemp(prefix="mover-quotes-test-")
sys.path.insert(0, HERE)
import goshare  # noqa: E402
import lugg  # noqa: E402
import main  # noqa: E402
import sbmcp  # noqa: E402

PARTS = lambda total, labor: {"total": total, "subtotal": 0, "laborDuration": labor * 60, "travelDistance": 46670, "adjustments": []}  # noqa: E731
# Lugg's Pickup for a 29-mile route, as its API answered it (Dec 2026).
PICKUP = {"displayRange": "$151.93 - $199.17", "travelDistance": 46670,
          "productObj": {"slug": "PICKUP", "name": "Lugg Pickup", "crewSize": 2, "description": "Sofa, boxes"},
          "fareStructure": {"base": 3800, "perMile": 224, "perMinuteLabor": 162, "perStop": 0, "includedMiles": 0},
          "fareEstimate": {"isFixed": False, "low": PARTS(15193, 22), "high": PARTS(19917, 49)},
          "availability": {"lastDate": "2027-02-17"}}
GOSHARE = {"pickup": "A St", "dropoff": "B St", "when": "2027-01-04 09:00:00", "time_zone": "America/Los_Angeles",
           "route": {"miles": 18.96, "minutes": 52}, "multiplier": 1, "items": [],
           "vehicle_types": [{"id": 20, "name": "Pickup Truck"}, {"id": 17, "name": "Box Truck"}],
           "quotes": [{"vehicle_id": 20, "helper": False, "ok": True, "estimate": {"upfront_price": 149.06, "upfront_estimated_duration": {"min": 76, "max": 96}}},
                      {"vehicle_id": 17, "helper": True, "ok": True, "estimate": {"upfront_price": 418.35}},
                      {"vehicle_id": 17, "helper": False, "ok": False, "error": "GoShare gave no estimate"}]}


class Parsing(unittest.TestCase):
    def test_clock(self):
        self.assertEqual(main.clock("9 AM"), "09:00")
        self.assertEqual(main.clock("4:30 pm"), "16:30")
        self.assertEqual(main.clock("12 am"), "00:00")
        self.assertEqual(main.clock("09:00"), "09:00")
        self.assertRaises(ValueError, main.clock, "25:00")
        self.assertRaises(ValueError, main.clock, "noonish")

    def test_place_and_items(self):
        self.assertEqual(main.place("1 Main St", "pickup"), {"address": "1 Main St", "stairs": 0, "elevator": False})
        self.assertRaises(ValueError, main.place, {"stairs": 1}, "pickup")
        self.assertEqual(main.items_of(["Boxes"]), [{"name": "Boxes", "quantity": 1}])
        self.assertRaises(ValueError, main.items_of, [])


class Pricing(unittest.TestCase):
    def test_lugg_follows_its_own_line(self):
        self.assertEqual(lugg.at_labor(PICKUP, 22), 151.93)
        self.assertEqual(lugg.at_labor(PICKUP, 49), 199.17)
        self.assertAlmostEqual(lugg.at_labor(PICKUP, 30), 165.93, places=2)
        row = lugg.rows({"quotes": [PICKUP]}, 30, "2027-03-01")[0]
        self.assertEqual((row["low"], row["high"], row["miles"]), (151.93, 199.17, 29.0))
        self.assertIn("2027-02-17", row["note"])

    def test_goshare_rows(self):
        rows, unpriced = goshare.rows(GOSHARE)
        self.assertEqual([(r["vehicle"], r["helper"], r["price"]) for r in rows],
                         [("Pickup Truck", False, 149.06), ("Box Truck", True, 418.35)])
        self.assertEqual(len(unpriced), 1)


class Quote(unittest.TestCase):
    def setUp(self):
        self.real = main.LUGG.quotes, main.ask_goshare
        main.LUGG.quotes = lambda p, d: {"pickup": {"name": "A"}, "dropoff": {"name": "B"}, "quotes": [PICKUP]}
        main.ask_goshare = lambda req: GOSHARE

    def tearDown(self):
        main.LUGG.quotes, main.ask_goshare = self.real

    def test_both_cheapest_first(self):
        out = main.quote("A St", "B St", "2027-01-04", "9 AM", [{"name": "Boxes", "quantity": 10}], labor_minutes=30)
        self.assertEqual([r["price"] for r in out["prices"]], [149.06, 165.93, 418.35])
        out = main.quote("A St", "B St", "2027-01-04", "9 AM", ["Boxes"])
        self.assertEqual([r["price"] for r in out["prices"]], [149.06, 151.93, 418.35])
        self.assertIn("GoShare Pickup Truck, driver only: $149.06", out["summary"])
        self.assertIn("Lugg Pickup, 2 movers", out["summary"])

    def test_one_failing_still_answers(self):
        def boom(req):
            raise goshare.GoShareError("page changed")
        main.ask_goshare = boom
        out = main.quote("A St", "B St", "2027-01-04", "09:00", ["Boxes"])
        self.assertEqual([r["service"] for r in out["prices"]], ["Lugg"])
        self.assertEqual(out["errors"], {"GoShare": "page changed"})

    def test_a_request_it_wont_price_is_the_callers(self):
        class Page:
            def tool(self, *a, **k):
                return ""

            def js(self, *a, **k):
                return {"error": 'GoShare needs a weight for "Sofa"', "refused": True}
        main.ask_goshare = lambda req: goshare.price(Page(), req)
        before = main.json.dumps([main.health[k] for k in ("failed", "service_failures", "last_error")])
        out = main.quote("A St", "B St", "2027-01-04", "09:00", ["Sofa"])
        self.assertIn("needs a weight", out["errors"]["GoShare"])
        with self.assertRaisesRegex(sbmcp.Refused, "needs a weight"):
            main.quote("A St", "B St", "2027-01-04", "09:00", ["Sofa"], services=["goshare"])
        with self.assertRaises(sbmcp.Refused):
            main.quote("A St", "B St", "tomorrow", "09:00", ["Sofa"])
        self.assertEqual(main.json.dumps([main.health[k] for k in ("failed", "service_failures", "last_error")]), before)

    def test_a_fault_still_counts(self):
        def boom(req):
            raise goshare.GoShareError("page changed")
        main.ask_goshare = boom
        before = main.health["service_failures"].get("GoShare", 0)
        with self.assertRaises(RuntimeError):
            main.quote("A St", "B St", "2027-01-04", "09:00", ["Boxes"], services=["goshare"])
        self.assertEqual(main.health["service_failures"]["GoShare"], before + 1)
        self.assertEqual(main.health["last_error"], {"GoShare": "page changed"})


class Over(BaseException):
    pass


class Clock:
    """The loop's clock: its sleeps pass at once, up to `hours`, with `at` {seconds: what happens then}."""

    def __init__(self, hours, at):
        self.now, self.end, self.at = 1e9, 1e9 + hours * 3600, {1e9 + s: f for s, f in at.items()}

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds
        for t in [t for t in self.at if t <= self.now]:
            self.at.pop(t)()
        if self.now >= self.end:
            raise Over


class Checks(unittest.TestCase):
    """The background loop over hours, on a clock of its own: `up(n)` says whether GoShare's nth load works."""

    def run_loop(self, hours, up, at=None):
        self.asked, self.lugg, self.beats, self.errors = [], [], [], []
        clock = Clock(hours, at or {})

        def ask(req):
            self.asked.append(clock.now - 1e9)
            if not up(len(self.asked)):
                raise goshare.GoShareError("didn't load")
            return GOSHARE

        def lugg_quotes(p, d):
            self.lugg.append(clock.now - 1e9)
            return {"pickup": {"name": "A"}, "dropoff": {"name": "B"}, "quotes": [PICKUP]}

        def emit(name, data, **_):
            (self.beats if name == "heartbeat" else self.errors).append((clock.now - 1e9, data))
        main.health["check"] = {}
        for own in getattr(main, "standing", {}).values():
            own.update(misses=0, why=None)
        ready = main.threading.Event()
        ready.set()
        with mock.patch.multiple(main, time=clock, ask_goshare=ask), mock.patch.multiple(main.app, emit=emit, _ready=ready, log=lambda *a: None), \
                mock.patch.object(main.LUGG, "quotes", lugg_quotes):
            self.assertRaises(Over, main.beat)
        self.failing = [t for t, b in self.beats if b["facts"]["failing"]]

    def test_one_miss_is_checked_again_soon_and_never_failing(self):
        self.run_loop(20, lambda n: n > 1)
        self.assertEqual(self.failing, [])
        self.assertEqual(self.errors, [])
        self.assertEqual(self.asked, [300, 600])
        self.assertEqual(self.lugg, [300])
        missed = [(t, b) for t, b in self.beats if b["facts"].get("missed")]
        self.assertEqual([t for t, _ in missed], [300])
        self.assertIn("missed one check: GoShare: didn't load", missed[0][1]["summary"])
        self.assertIsNone(self.beats[-1][1]["facts"]["check"]["missed"])

    def test_two_in_a_row_fail_once_and_clear_when_its_back(self):
        self.run_loop(20, lambda n: n > 4)
        self.assertEqual(self.failing[0], 600)
        self.assertEqual(len(self.errors), 1)
        self.assertEqual(self.asked, [300, 600, 600 + 7200, 600 + 2 * 7200, 600 + 3 * 7200])
        self.assertLess(self.failing[-1], self.asked[-1])
        self.assertEqual(self.beats[-1][1]["summary"], "Ready")
        self.assertEqual(self.lugg, [300])

    def test_a_good_quote_clears_it(self):
        def quote(services):
            return lambda: main.quote("A St", "B St", "2027-01-04", "09:00", ["Boxes"], services=services)
        self.run_loop(20, lambda n: n > 2, {1200: quote(["lugg"]), 1800: quote(["goshare"])})
        self.assertEqual(self.failing[0], 600)
        self.assertEqual(max(self.failing), 600)
        self.assertEqual(self.asked, [300, 600, 1800])
        self.assertEqual([b["summary"] for t, b in self.beats if t == 1800], ["Ready"])

    def test_healthy_is_once_a_day(self):
        self.run_loop(47, lambda n: True)
        self.assertEqual(self.asked, [300, 300 + 86400])
        self.assertEqual(self.failing, [])


if __name__ == "__main__":
    unittest.main()
