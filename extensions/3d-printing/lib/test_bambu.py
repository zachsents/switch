"""Tests for bambu.py's print planning: python3 -m unittest discover lib (stdlib only, no printer)."""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import bambu  # noqa: E402


def tray(slot: int, kind: str, color: str) -> dict:
    return {"id": str(slot), "tray_type": kind, "tray_color": f"{color}FF", "tray_uuid": "0" * 32, "tag_uid": "0" * 16}


def ams(*units: list[dict]) -> dict:
    bits = 0
    for a, unit in enumerate(units):
        for t in unit:
            bits |= 1 << (a * 4 + int(t["id"]))
    return {"tray_now": "255", "tray_exist_bits": f"{bits:x}", "ams": [{"id": str(a), "tray": unit} for a, unit in enumerate(units)]}


def h2(right: str = "", left: str = "") -> dict:
    """An H2C/H2D report: two AMS units, a virtual tray per extruder."""
    return {"gcode_state": "IDLE", "ams": ams([tray(0, "PLA", "00AE42")], [tray(1, "PLA", "000000")]),
            "vir_slot": [{"id": "254", "tray_type": left, "tray_color": "FFFFFFFF"}, {"id": "255", "tray_type": right, "tray_color": "000000FF"}],
            "device": {"extruder": {"info": [{"id": 0}, {"id": 1}]}}}


P1S = {"gcode_state": "IDLE", "ams": ams([tray(0, "PLA", "00AE42")]), "vt_tray": {"id": "254", "tray_type": "TPU", "tray_color": "000000FF"}}
PLA_TPU = [{"id": 1, "type": "PLA", "color": "00AE42", "idx": "GFL95", "extruder": 1},
           {"id": 2, "type": "TPU", "color": "000000", "idx": "GFU99", "extruder": 2}]


class MixedPlan(unittest.TestCase):
    def test_h2_runs_ams_and_the_right_external_spool(self):
        plan = bambu.plan_filaments(h2(right="TPU"), PLA_TPU, None, [0, "ext"], model="H2C")
        self.assertTrue(plan["use_ams"])
        self.assertEqual(plan["mapping"], [0, -1])
        self.assertEqual(plan["mapping2"], [{"ams_id": 0, "slot_id": 0}, {"ams_id": 255, "slot_id": 0}])
        self.assertEqual(plan["ext"], {2: 255})
        self.assertEqual(bambu.describe_plan(plan), "filament 1 -> AMS A1, filament 2 -> external spool (right)")
        payload = bambu.project_file_payload("x.gcode.3mf", "0", plan)["print"]
        self.assertEqual(payload["ams_mapping"], [0, -1])
        self.assertEqual(payload["ams_mapping2"], [{"ams_id": 0, "slot_id": 0}, {"ams_id": 255, "slot_id": 0}])
        self.assertTrue(payload["use_ams"])
        self.assertEqual(plan["signature"], {"ams": [[0, "PLA", "00AE42"], ["ext255", "TPU", "000000"]]})
        self.assertFalse(bambu.spool_changed(plan["signature"], plan["signature"]))

    def test_left_extruder_uses_the_deputy_tray(self):
        fils = [{**PLA_TPU[0], "extruder": 2}, {**PLA_TPU[1], "extruder": 1}]
        plan = bambu.plan_filaments(h2(left="TPU"), fils, None, [0, "ext"], model="H2D")
        self.assertEqual(plan["mapping2"][1], {"ams_id": 254, "slot_id": 0})
        self.assertIn("external spool (left)", bambu.describe_plan(plan))

    def test_model_from_the_report(self):
        plan = bambu.plan_filaments(h2(right="TPU"), PLA_TPU, None, [0, "ext"])
        self.assertEqual(plan["mapping"], [0, -1])

    def test_empty_external_spool_refuses_unless_forced(self):
        with self.assertRaisesRegex(bambu.Unfit, "right external spool, which is empty"):
            bambu.plan_filaments(h2(), PLA_TPU, None, [0, "ext"], model="H2C")
        plan = bambu.plan_filaments(h2(), PLA_TPU, None, [0, "ext"], force=True, model="H2C")
        self.assertEqual(plan["mapping2"][1], {"ams_id": 255, "slot_id": 0})
        self.assertFalse(plan["known"])

    def test_wrong_external_type_refuses_unless_forced(self):
        with self.assertRaisesRegex(bambu.Unfit, "right external spool is PETG"):
            bambu.plan_filaments(h2(right="PETG"), PLA_TPU, None, [0, "ext"], model="H2C")
        plan = bambu.plan_filaments(h2(right="PETG"), PLA_TPU, None, [0, "ext"], force=True, model="H2C")
        self.assertTrue(any("holds PETG" in n for n in plan["notes"]))

    def test_single_extruder_still_refuses_mixing(self):
        with self.assertRaisesRegex(bambu.Unfit, "not both"):
            bambu.plan_filaments(P1S, PLA_TPU, None, [0, "ext"], model="P1S")
        p2s = {**h2(right="TPU"), "device": {"extruder": {"info": [{"id": 0}]}}}
        with self.assertRaisesRegex(bambu.Unfit, "not both"):
            bambu.plan_filaments(p2s, PLA_TPU, None, [0, "ext"], model="P2S")
        with self.assertRaisesRegex(bambu.Unfit, "not both"):
            bambu.plan_filaments(p2s, PLA_TPU, None, [0, "ext"])

    def test_ams_only_plan_unchanged(self):
        plan = bambu.plan_filaments(h2(), PLA_TPU[:1] + [{**PLA_TPU[1], "type": "PLA"}], None, [0, 5], model="H2C")
        self.assertNotIn("mapping2", plan)
        payload = bambu.project_file_payload("x.gcode.3mf", "0", plan)["print"]
        self.assertEqual(payload["ams_mapping"], [0, 5])
        self.assertEqual(payload["ams_mapping2"], [{"ams_id": 0, "slot_id": 0}, {"ams_id": 1, "slot_id": 1}])


class ExternalSpool(unittest.TestCase):
    def test_reads_vir_slot_on_an_h2(self):
        self.assertEqual(bambu.ext_tray(h2(right="TPU", left="PLA"))["tray_type"], "TPU")
        self.assertEqual(bambu.ext_tray(h2(right="TPU", left="PLA"), 254)["tray_type"], "PLA")
        self.assertEqual(bambu.ext_tray(P1S)["tray_type"], "TPU")

    def test_external_only_checks_the_h2_spool(self):
        with self.assertRaisesRegex(bambu.Unfit, "external spool is PETG"):
            bambu.plan_filaments(h2(right="PETG"), PLA_TPU[1:], "ext", model="H2C")
        plan = bambu.plan_filaments(h2(right="TPU"), [{**PLA_TPU[1], "id": 1}], "ext", model="H2C")
        self.assertFalse(plan["use_ams"])
        self.assertEqual(bambu.describe_plan(plan), "external spool")


class AmsHt(unittest.TestCase):
    """An AMS HT is unit 128 on, one slot each: HT1 is global tray 512."""

    def test_tray_arg_and_label(self):
        self.assertEqual(bambu.tray_arg("HT1"), 512)
        self.assertEqual(bambu.tray_arg("ht2"), 516)
        self.assertEqual(bambu.tray_label(512), "HT1")
        self.assertEqual(bambu.tray_label(516), "HT2")
        self.assertEqual(bambu.tray_label(5), "B2")
        self.assertEqual(bambu.ams_map_arg("A1,HT1"), [0, 512])

    def test_describe_plan_names_ht1(self):
        report = {**h2(), "ams": {"tray_now": "255", "tray_exist_bits": "1",
                                  "ams": [{"id": "0", "tray": [tray(0, "PLA", "00AE42")]}, {"id": "128", "tray": [tray(0, "PLA", "000000")]}]}}
        fils = [PLA_TPU[0], {**PLA_TPU[1], "type": "PLA"}]
        plan = bambu.plan_filaments(report, fils, None, [0, bambu.tray_arg("HT1")], model="H2C")
        self.assertEqual(plan["mapping"], [0, 512])
        self.assertEqual(bambu.describe_plan(plan), "filament 1 -> AMS A1, filament 2 -> AMS HT1")

    def test_slots_label_ht1(self):
        report = {"ams": {"tray_now": "255", "tray_exist_bits": "1", "ams": [{"id": "0", "tray": [tray(0, "PLA", "00AE42")]},
                                                                            {"id": "128", "tray": [tray(0, "PETG", "000000")]}]}}
        labels = {s["tray"]: s["label"] for s in bambu.ams_trays(report)}
        self.assertEqual(labels, {0: "A1", 512: "HT1"})


if __name__ == "__main__":
    unittest.main()


class StudioProject(unittest.TestCase):
    """Studio's model_settings.config after --orient: list values with bare quotes inside value="..."."""

    CONFIG = """<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="2">
    <metadata key="name" value="Base-1.stl"/>
    <metadata key="compatible_printers" value=""Bambu Lab X1 Carbon 0.4 nozzle";"Bambu Lab P1S 0.4 nozzle""/>
    <metadata key="print_extruder_variant" value=""Direct Drive Standard";"Direct Drive High Flow""/>
  </object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <model_instance>
      <metadata key="object_id" value="2"/>
    </model_instance>
  </plate>
</config>
"""

    def project(self) -> Path:
        import tempfile
        import zipfile
        path = Path(tempfile.mkdtemp()) / "arranged.3mf"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("Metadata/model_settings.config", self.CONFIG)
        return path

    def test_counts_plate_one_despite_bare_quotes(self):
        self.assertEqual(bambu.on_plate_one(self.project()), 1)

    def test_reads_values_with_their_quotes(self):
        import zipfile
        with zipfile.ZipFile(self.project()) as z:
            obj = next(bambu.model_settings(z).iter("object"))
        values = {m.get("key"): m.get("value") for m in obj.findall("metadata")}
        self.assertEqual(values["name"], "Base-1.stl")
        self.assertEqual(values["compatible_printers"], '"Bambu Lab X1 Carbon 0.4 nozzle";"Bambu Lab P1S 0.4 nozzle"')
