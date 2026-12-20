"""mover-quotes' tests: its parsing and pricing against recorded answers, both services faked."""
import os
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
os.environ["SB_HOME"] = tempfile.mkdtemp(prefix="mover-quotes-test-")
sys.path.insert(0, HERE)
import goshare  # noqa: E402
import lugg  # noqa: E402
import main  # noqa: E402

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


if __name__ == "__main__":
    unittest.main()
