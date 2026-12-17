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


PLA_ONLY = [{"id": 1, "type": "PLA", "color": "00AE42", "idx": "GFL95", "extruder": 1}]
PLAIN = {"ams": None, "ams_map": None, "force": False}


class LeftoverState(unittest.TestCase):
    """FAILED and FINISH are the last job's: only a job on the printer holds a send."""

    def test_failed_with_an_old_error_takes_a_job(self):
        failed = {**P1S, "gcode_state": "FAILED", "print_error": 0x0300400B, "hms": [{"attr": 0x03000200, "code": 0x0001000B}]}
        self.assertIsNone(bambu.unfit(failed, PLA_ONLY, PLAIN, "P1S"))

    def test_finish_takes_a_job(self):
        self.assertIsNone(bambu.unfit({**P1S, "gcode_state": "FINISH"}, PLA_ONLY, PLAIN, "P1S"))

    def test_a_job_on_it_holds_it(self):
        for state in ("RUNNING", "PREPARE", "PAUSE"):
            self.assertEqual(bambu.unfit({**P1S, "gcode_state": state}, PLA_ONLY, PLAIN, "P1S"), state)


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


class CornerRule(unittest.TestCase):
    """Big rectangular PLA parts peeled at their corners away from a brim 0.23 mm off the wall (Dec 2026)."""

    def args(self, **kw):
        from types import SimpleNamespace
        return SimpleNamespace(**{"brim": None, "brim_type": None, "brim_gap": None, **kw})

    def test_a_big_plates_brim_touches_the_part(self):
        p = bambu.brim_settings(self.args(), 8.0, 0.15, big=True)
        self.assertEqual((p["brim_type"], p["brim_object_gap"], p["elefant_foot_compensation"]), ("outer_only", "0", "0"))

    def test_a_small_plate_keeps_the_default_gap(self):
        self.assertEqual(bambu.brim_settings(self.args(), 5.0, 0.15), {"brim_type": "outer_only", "brim_width": "5", "brim_object_gap": "0.1"})

    def test_big_pla_gets_a_full_touching_brim_and_nothing_more(self):
        self.assertEqual(bambu.brim_width(self.args(), ["PLA"], True, flat=True), 8.0)
        self.assertEqual(bambu.brim_width(self.args(), ["PLA"], False, flat=True), 0.0)
        p = bambu.brim_settings(self.args(), 8.0, 0.15, big=True)
        self.assertEqual((p["brim_type"], p["brim_width"], p["brim_object_gap"]), ("outer_only", "8", "0"))
        self.assertFalse(hasattr(bambu, "corner_pads"))

    def test_ear_points_file(self):
        text = bambu.brim_ear_points([[(57.0, 78.0)], [], [(-1.5, 2.0)]], 10)
        self.assertEqual(text, "brim_points_format_version=1\nobject_id=1|57.0000 78.0000 -1000 10 -1\nobject_id=3|-1.5000 2.0000 -1000 10 -1\n")
        self.assertEqual(bambu.brim_ear_points([[], []], 10), "")


class PlateObjects(unittest.TestCase):
    """What skip reads: slice_info's identify_ids and names, placed by plate_1.json's boxes (whose ids are Studio's
    print-object ids, not the identify_ids, so they're matched by name)."""

    def plate(self, info: str, boxes: list[dict]) -> Path:
        import json, tempfile, zipfile  # noqa: E401
        path = Path(tempfile.mkdtemp()) / "p.gcode.3mf"
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("Metadata/slice_info.config", info)
            z.writestr("Metadata/plate_1.json", json.dumps({"bbox_objects": boxes}))
        self.addCleanup(lambda: __import__("shutil").rmtree(path.parent, ignore_errors=True))
        return path

    def test_each_object_with_its_id_and_where_it_sits(self):
        info = ('<config><plate><metadata key="label_object_enabled" value="true"/>'
                '<object identify_id="88" name="guard-w9.60-3dot.stl" skipped="false" />'
                '<object identify_id="77" name="guard-w9.50-2dot.stl" skipped="false" />'
                '<object identify_id="66" name="guard-w9.40-1dot.stl" skipped="false" /></plate></config>')
        boxes = [{"id": 52, "name": "guard-w9.60-3dot.stl", "bbox": [182.3, 164.7, 204.0, 186.4]},
                 {"id": 53, "name": "guard-w9.50-2dot.stl", "bbox": [146.0, 164.7, 167.6, 186.4]},
                 {"id": 54, "name": "guard-w9.40-1dot.stl", "bbox": [164.2, 133.6, 185.7, 155.3]}]
        plate = bambu.plate_objects(self.plate(info, boxes))
        self.assertTrue(plate["labels"])
        self.assertEqual([(o["index"], o["id"], o["name"], o["where"]) for o in plate["objects"]],
                         [(1, 88, "guard-w9.60-3dot", "back-right"), (2, 77, "guard-w9.50-2dot", "back-left"), (3, 66, "guard-w9.40-1dot", "front")])

    def test_a_plate_without_labels_says_so(self):
        info = ('<config><plate><metadata key="label_object_enabled" value="false"/>'
                '<object identify_id="2" name="a.stl" skipped="false" /></plate></config>')
        self.assertFalse(bambu.plate_objects(self.plate(info, []))["labels"])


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


def hotend(nid: int, kind: str, diameter: float, fila: str = "", stat: int = 0) -> dict:
    return {"id": nid, "type": kind, "diameter": diameter, "fila_id": fila, "stat": stat}


def h2c(*rack: dict, mounted: dict | None = None, left: dict | None = None, tar: int = 21, ht: str = "PPS-CF") -> dict:
    """An H2C as one reported in December 2026: a 0.2 stainless hotend on the right extruder, a 0.4 hardened one on
    the left, the rack's hotends, AMS A on the left extruder, B and the AMS HT on the right."""
    ends = [left or hotend(1, "HS01", 0.4), mounted or hotend(0, "HS00", 0.2, "GFT02"), *rack]
    exist = sum(1 << n["id"] for n in ends)
    return {"gcode_state": "IDLE",
            "ams": {"tray_now": "255", "tray_exist_bits": "1",
                    "ams": [{"id": "0", "info": "11001103", "tray": [tray(0, "PLA", "00AE42")]},
                            {"id": "1", "info": "10001003", "tray": [tray(0, "PVA", "D3C5A3")]},
                            {"id": "128", "info": "10002004", "tray": [{**tray(0, ht, "000000"), "tray_info_idx": "GFT02"}]}]},
            "vir_slot": [{"id": "254", "tray_type": ""}, {"id": "255", "tray_type": "TPU", "tray_color": "000000FF"}],
            "device": {"extruder": {"info": [{"id": 0}, {"id": 1}]},
                       "nozzle": {"exist": exist, "info": ends, "src_id": tar, "tar_id": tar, "state": 0}}}


H2C_RACK = (hotend(16, "HS01", 0.4, "GFL99"), hotend(17, "HS01", 0.4, "GFL99"), hotend(18, "HS01", 0.4, "GFL99"),
              hotend(19, "HS01", 0.6), hotend(20, "HS01", 0.4, "GFN04"))
PPS_CF = {"id": 1, "type": "PPS-CF", "color": "000000", "idx": "GFT02", "extruder": 1,
          "nozzle": {"diameter": 0.4, "volume": "Standard", "hrc": 40}}
HT1 = 512


def hotends_plan(state: dict, filaments: list[dict], slots: list, model: str | None = "H2C", force: bool = False) -> dict:
    return bambu.with_hotends(state, filaments, bambu.plan_filaments(state, filaments, None, slots, force, model), model, force)


class Hotends(unittest.TestCase):
    """A printer with a hotend rack (the H2C) is told which hotend each filament prints with, and one that would print
    an abrasive through a soft nozzle, or with a nozzle of another size than the slice's, is refused."""

    def test_reads_an_h2cs_hotends(self):
        ends = {h["pos"]: h for h in bambu.hotends(h2c(*H2C_RACK))}
        self.assertEqual(ends[21]["name"], "right extruder")  # the mounted one, by the rack's tar_id
        self.assertEqual((ends[21]["material"], ends[21]["diameter"], ends[21]["mounted"]), ("stainless steel", 0.2, True))
        self.assertEqual((ends[1]["name"], ends[1]["extruder"]), ("left extruder", 1))
        self.assertEqual((ends[20]["name"], ends[20]["material"], ends[20]["extruder"]), ("rack slot 5", "hardened steel", 0))
        self.assertEqual(bambu.describe_hotend(ends[19]), "rack slot 4: 0.6 mm hardened steel")

    def test_abrasive_on_the_rack_gets_a_hardened_hotend_of_the_slices_size(self):
        plan = hotends_plan(h2c(*H2C_RACK), [PPS_CF], [HT1])
        mapping = plan["nozzle_mapping"]
        self.assertEqual(len(mapping), 32)
        self.assertIn(mapping[0], (16, 17, 18, 20))
        self.assertEqual(mapping[1:], [-1] * 31)
        payload = bambu.project_file_payload("x.gcode.3mf", "0", plan)["print"]
        self.assertEqual(payload["nozzle_mapping"], mapping)
        self.assertEqual(payload["ams_mapping"], [HT1])
        self.assertEqual(payload["ams_mapping2"], [{"ams_id": 128, "slot_id": 0}])
        self.assertIn("hardened steel", bambu.describe_plan(plan))
        # the slice put it on the left extruder, but the AMS HT feeds the right: said, not refused
        self.assertTrue(any("feeds the right one" in n for n in plan["notes"]))

    def test_no_hardened_hotend_of_that_size_refuses_even_forced(self):
        rack = (hotend(16, "HS00", 0.4), hotend(19, "HS01", 0.6))
        for force in (False, True):
            with self.assertRaisesRegex(bambu.Unfit, r"PPS-CF.*0\.4 mm.*no hotend on the right extruder fits.*abrasive"):
                hotends_plan(h2c(*rack), [PPS_CF], [HT1], force=force)

    def test_a_size_other_than_the_slices_refuses(self):
        pla = {**PPS_CF, "type": "PLA", "idx": "GFA00", "nozzle": {"diameter": 0.4, "volume": "Standard", "hrc": 3}}
        with self.assertRaisesRegex(bambu.Unfit, "is 0.2 mm, the slice is for 0.4 mm"):
            hotends_plan(h2c(hotend(16, "HS00", 0.2), ht="PLA"), [pla], [HT1])

    def test_the_mounted_hotend_when_it_fits(self):
        state = h2c(*H2C_RACK, mounted=hotend(0, "HS01", 0.4))
        plan = hotends_plan(state, [PPS_CF], [HT1])
        self.assertEqual(plan["nozzle_mapping"][0], 21)  # Studio names the mounted main hotend by tar_id

    def test_a_hotend_that_last_ran_the_filament_first(self):
        rack = (hotend(16, "HS01", 0.4, "GFL99"), hotend(20, "HS01", 0.4, "GFT02"))
        self.assertEqual(hotends_plan(h2c(*rack), [PPS_CF], [HT1])["nozzle_mapping"][0], 20)

    def test_skips_a_hotend_that_isnt_there_or_is_abnormal(self):
        state = h2c(hotend(16, "HS01", 0.4, stat=2), hotend(17, "HS01", 0.4))
        self.assertEqual(hotends_plan(state, [PPS_CF], [HT1])["nozzle_mapping"][0], 17)
        state["device"]["nozzle"]["exist"] &= ~(1 << 17)
        with self.assertRaises(bambu.Unfit):
            hotends_plan(state, [PPS_CF], [HT1])

    def test_left_ams_prints_with_the_left_hotend(self):
        pla = {"id": 1, "type": "PLA", "color": "00AE42", "idx": "GFA00", "extruder": 1, "nozzle": {"diameter": 0.4, "volume": "Standard"}}
        plan = hotends_plan(h2c(*H2C_RACK), [pla], [0])
        self.assertEqual(plan["nozzle_mapping"][0], 1)
        self.assertEqual(plan["notes"], [])
        with self.assertRaisesRegex(bambu.Unfit, "on the left extruder"):
            hotends_plan(h2c(*H2C_RACK, left=hotend(1, "HS01", 0.6)), [pla], [0])

    def test_two_filaments_take_two_hotends(self):
        state = h2c(*H2C_RACK)
        state["ams"]["ams"][1]["tray"] = [tray(0, "PPS-CF", "000000"), tray(1, "PPS-CF", "FFFFFF")]
        fils = [PPS_CF, {**PPS_CF, "id": 2, "color": "FFFFFF"}]
        mapping = hotends_plan(state, fils, [4, 5])["nozzle_mapping"]
        self.assertNotEqual(mapping[0], mapping[1])
        self.assertTrue({mapping[0], mapping[1]} <= {16, 17, 18, 20})

    def test_no_hotend_report_on_a_rack_printer_refuses(self):
        state = h2c()
        del state["device"]["nozzle"]
        with self.assertRaisesRegex(bambu.Unfit, "reports no hotend"):
            hotends_plan(state, [PPS_CF], [HT1])

    def test_abrasive(self):
        for kind in ("PPS-CF", "PAHT-CF", "PA6-GF", "PETG-CF", "CF", "pla-cf"):
            self.assertTrue(bambu.abrasive(kind), kind)
        for kind in ("PLA", "PETG", "ASA", "TPU", "PCTG", None):
            self.assertFalse(bambu.abrasive(kind), kind)


class SingleNozzle(unittest.TestCase):
    """A printer without a rack: its nozzle is checked, no nozzle_mapping sent; force passes a P1's stale setting."""

    PA_CF = {"id": 1, "type": "PA-CF", "color": "000000", "idx": "GFN03", "nozzle": {"diameter": 0.4, "volume": None, "hrc": 40}}

    def p1s(self, kind: str | None, diameter: str | None = "0.4") -> dict:
        state = {**P1S, "ams": ams([tray(0, "PA-CF", "000000")])}
        return {**state, **({"nozzle_type": kind} if kind else {}), **({"nozzle_diameter": diameter} if diameter else {})}

    def test_stainless_refuses_unless_forced(self):
        with self.assertRaisesRegex(bambu.Unfit, "stainless steel, and PA-CF is abrasive"):
            hotends_plan(self.p1s("stainless_steel"), [self.PA_CF], [0], model="P1S")
        plan = hotends_plan(self.p1s("stainless_steel"), [self.PA_CF], [0], model="P1S", force=True)
        self.assertTrue(any(n.startswith("force: ") for n in plan["notes"]))
        self.assertNotIn("nozzle_mapping", bambu.project_file_payload("x.gcode.3mf", "0", plan)["print"])

    def test_hardened_of_the_size_runs(self):
        plan = hotends_plan(self.p1s("hardened_steel"), [self.PA_CF], [0], model="P1S")
        self.assertEqual(plan["notes"], [])
        self.assertNotIn("nozzle_mapping", plan)

    def test_another_size_refuses(self):
        with self.assertRaisesRegex(bambu.Unfit, "is 0.6 mm, the slice is for 0.4 mm"):
            hotends_plan(self.p1s("hardened_steel", "0.6"), [self.PA_CF], [0], model="P1S")

    def test_no_nozzle_report_runs_as_before(self):
        plan = hotends_plan(self.p1s(None, None), [self.PA_CF], [0], model="P1S")
        self.assertEqual(plan["hotends"], {})

    def test_a_p2s_device_nozzle(self):
        state = {**self.p1s(None, None), "device": {"nozzle": {"exist": 1, "info": [hotend(0, "HS00", 0.4)]}}}
        with self.assertRaisesRegex(bambu.Unfit, "stainless steel"):
            hotends_plan(state, [self.PA_CF], [0], model="P2S")


class SlicedNozzle(unittest.TestCase):
    INFO = ('<metadata key="nozzle_diameters" value="0.4,0.6"/>\n'
            '<filament id="1" tray_info_idx="GFT02" type="PPS-CF" color="#000000" group_id="0" nozzle_diameter="0.40" volume_type="Standard"/>\n'
            '<filament id="2" tray_info_idx="GFL99" type="PLA" color="#FFFFFF"/>')
    GCODE = "; nozzle_diameter = 0.4,0.6\n; nozzle_volume_type = Standard,High Flow\n; required_nozzle_HRC = 40,3\n"

    def test_from_the_filament_line(self):
        self.assertEqual(bambu.sliced_nozzle(self.INFO, self.GCODE, {"id": 1, "extruder": 1}),
                         {"diameter": 0.4, "volume": "Standard", "hrc": 40})

    def test_from_the_extruder_it_maps_to(self):
        self.assertEqual(bambu.sliced_nozzle(self.INFO, self.GCODE, {"id": 2, "extruder": 2}),
                         {"diameter": 0.6, "volume": "High Flow", "hrc": 3})

    def test_a_single_extruder_slice(self):
        self.assertEqual(bambu.sliced_nozzle("", "; nozzle_diameter = 0.6\n", {"id": 1}), {"diameter": 0.6, "volume": None, "hrc": None})


class ForPrinter(unittest.TestCase):
    def test_drops_the_meshes_and_keeps_what_the_printer_runs(self):
        import tempfile, zipfile
        with tempfile.TemporaryDirectory() as d:
            src = Path(d) / "a.gcode.3mf"
            root = ('<model><resources>\n  <object id="2" type="model">\n   <components>\n    <component p:path="/3D/Objects/object_1.model" objectid="1"/>\n'
                    '   </components>\n  </object>\n </resources>\n <build><item objectid="2"/></build></model>')
            with zipfile.ZipFile(src, "w") as z:
                z.writestr("3D/3dmodel.model", root)
                z.writestr("3D/Objects/object_1.model", "x" * 10000)
                z.writestr("3D/_rels/3dmodel.model.rels", "rels")
                z.writestr("Metadata/plate_1.gcode", "G28\n")
                z.writestr("Metadata/plate_1.png", "png")
            old = bambu.CACHE
            bambu.CACHE = Path(d) / "work"
            try:
                out = bambu.for_printer(src)
                self.assertEqual(out.name, src.name)
                with zipfile.ZipFile(out) as z:
                    self.assertEqual(sorted(z.namelist()), ["3D/3dmodel.model", "Metadata/plate_1.gcode", "Metadata/plate_1.png"])
                    model = z.read("3D/3dmodel.model").decode()
                    self.assertNotIn("<object", model)
                    self.assertIn('<item objectid="2"/>', model)
                    self.assertEqual(z.read("Metadata/plate_1.gcode"), b"G28\n")
                self.assertEqual(bambu.for_printer(out), out)
            finally:
                bambu.CACHE = old


class WorkFolder(unittest.TestCase):
    """A failed slice leaves no folder (75 of them, 1 GB, on Dec 10), only its log; what killed runs left is
    tidied; the slicer runs through Switch's `heavy` when it's there."""

    def setUp(self):
        import os
        import tempfile
        self.tmp = Path(tempfile.mkdtemp())
        self.cache, self.studio, self.saved = bambu.CACHE, bambu.STUDIO, os.environ.get("SWITCH_HEAVY")
        bambu.CACHE = self.tmp / "work"
        self.calls = self.tmp / "calls"
        # A slicer that fails, and a `heavy` that notes it ran and runs what it's given.
        studio = self.tmp / "studio"
        studio.write_text("#!/bin/sh\necho 'error: no plate' >&2\nexit 1\n")
        studio.chmod(0o755)
        heavy = self.tmp / "heavy"
        heavy.write_text(f"#!/bin/sh\necho heavy >> '{self.calls}'\nexec \"$@\"\n")
        heavy.chmod(0o755)
        bambu.STUDIO = studio
        os.environ["SWITCH_HEAVY"] = str(heavy)

    def tearDown(self):
        import os
        import shutil
        bambu.CACHE, bambu.STUDIO = self.cache, self.studio
        if self.saved is None:
            os.environ.pop("SWITCH_HEAVY", None)
        else:
            os.environ["SWITCH_HEAVY"] = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_failed_slice_leaves_its_log_only(self):
        stl = self.tmp / "part.stl"
        stl.write_text("solid x\nendsolid x\n")
        with self.assertRaises(SystemExit) as failed:
            bambu.run_slicer([[(str(stl), 1)]], self.tmp / "out.gcode.3mf", {}, [{}], False, False)
        self.assertIn("failed-slice.log", str(failed.exception.code))
        self.assertEqual([p.name for p in bambu.CACHE.iterdir()], ["failed-slice.log"])
        self.assertIn("no plate", (bambu.CACHE / "failed-slice.log").read_text())
        self.assertEqual(self.calls.read_text().split(), ["heavy"])

    def test_tidy_takes_what_killed_runs_left(self):
        import os
        old, new = bambu.CACHE / "slice-old", bambu.CACHE / "slice-new"
        sent_old, sent_new = bambu.CACHE / "send" / "a.gcode.3mf", bambu.CACHE / "purge" / "b.gcode.3mf"
        for d in (old, new, sent_old.parent, sent_new.parent):
            d.mkdir(parents=True)
        sent_old.write_text("x")
        sent_new.write_text("x")
        now = 2_000_000_000
        os.utime(old, (now - bambu.STALE_SLICE_S - 60,) * 2)
        os.utime(new, (now - 60,) * 2)
        os.utime(sent_old, (now - bambu.STALE_COPY_S - 60,) * 2)
        os.utime(sent_new, (now - 60,) * 2)
        bambu.tidy_work(now)
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())
        self.assertFalse(sent_old.exists())
        self.assertTrue(sent_new.exists())


SQUARE_256 = {"printable_area": ["0x0", "256x0", "256x256", "0x256"], "bed_exclude_area": ["0x0", "18x0", "18x28", "0x28"]}
H2C_BED = {"printable_area": ["0x0", "330x0", "330x320", "0x320"], "bed_exclude_area": []}
# A 0.12 mm layer's prime tower as Studio printed it from its default spot (x 15, y 220) on a P2S: it ran to y 262.
OFF_THE_BACK = ("; WIPE_TOWER_BRIM_START\nG1 X11.8 Y216.8 F3000\nG1 X58.2 Y216.8 E1.2\n; WIPE_TOWER_BRIM_END\n"
                "G1 X100 Y300 ; a travel, no extrusion\n; WIPE_TOWER_START\nG1 X52.5 Y256.5\nG1 X17.5 E1.3\nG1 Y262.3 E0.6\n"
                "G1 Y250 E-0.8\n; WIPE_TOWER_END\nG1 X128 Y128 E2\n")


class PrimeTower(unittest.TestCase):
    """Two-filament P2S plates at 0.12 mm layers were all refused (Dec 2026): Studio's CLI put the prime tower at y 220,
    it grew 46 mm, past the back of the 256 mm bed, and the only error shown was the end G-code's "Invalid T65535"."""

    def test_the_tower_starts_with_room_to_grow(self):
        self.assertEqual(bambu.tower_spot(SQUARE_256), {"wipe_tower_x": "15", "wipe_tower_y": "196"})
        self.assertEqual(bambu.tower_spot(H2C_BED), {"wipe_tower_x": "15", "wipe_tower_y": "220"})  # room enough already
        _, y0, _, y1 = bambu.bed(SQUARE_256)[0]
        self.assertLessEqual(float(bambu.tower_spot(SQUARE_256)["wipe_tower_y"]) + 53, y1)  # the 0.08 mm layers' tower

    def test_the_printed_tower_is_read_from_the_gcode(self):
        self.assertEqual(bambu.tower_box(OFF_THE_BACK), (11.8, 216.8, 58.2, 262.3))
        self.assertIsNone(bambu.tower_box("G1 X10 Y10 E1\n"))

    def test_a_tower_off_the_bed_moves_back_on(self):
        area = bambu.bed(SQUARE_256)[0]
        moved = bambu.tower_moved({"wipe_tower_x": "15", "wipe_tower_y": "220"}, bambu.tower_box(OFF_THE_BACK), area)
        self.assertEqual(moved, {"wipe_tower_x": "15", "wipe_tower_y": "210.7"})
        self.assertIsNone(bambu.tower_moved({}, (11.8, 192.8, 58.2, 238.3), area))
        self.assertEqual(bambu.tower_moved({"wipe_tower_x": ["250"], "wipe_tower_y": ["5"]}, (246.8, 1.8, 285.0, 40.0), area),
                         {"wipe_tower_x": "218", "wipe_tower_y": "5"})

    def test_the_failure_is_studios_reason_not_t65535(self):
        import tempfile
        work = Path(tempfile.mkdtemp())
        (work / "result.json").write_text('{"error_string": "Found G-code outside of the printable area.", "return_code": -104}')
        log = ("[error]   [GCodeProcessor.cpp:5973 process_T] Invalid T command (T65535).\n"
               "[error]   [BambuStudio.cpp:7759 run] plate 1: found gcode unprintable! error_code = 4\nrun found error, exit\n")
        self.assertEqual(bambu.slicer_failure(work, log), "Found G-code outside of the printable area.")
        (work / "result.json").unlink()
        self.assertEqual(bambu.slicer_failure(work, log + "[error] no plate\n"), "[error] no plate")


class PrimeTowerRetry(unittest.TestCase):
    """A plate whose tower still grows off the bed is sliced once more with the tower moved back on, unless it was
    placed by hand. Needs Bambu Studio's presets (machine_profile); the slicer itself is a stand-in."""

    def setUp(self):
        import os
        import tempfile
        self.tmp = Path(tempfile.mkdtemp())
        self.cache, self.studio, self.machine = bambu.CACHE, bambu.STUDIO, (bambu.MACHINE, bambu.MODEL, bambu.NOZZLE)
        self.saved = os.environ.pop("SWITCH_HEAVY", None)
        bambu.CACHE = self.tmp / "work"
        studio = self.tmp / "studio"
        # Refuses a tower at y 220 the way Studio does (the G-code it left, result.json's -104), slices anything else.
        studio.write_text(f"""#!/usr/bin/env python3
import json, sys
from pathlib import Path
a = sys.argv
out = Path(a[a.index("--outputdir") + 1])
process = json.loads(Path(a[a.index("--load-settings") + 1].split(";")[1]).read_text())
with open("{self.tmp}/calls", "a") as f:
    f.write(process.get("wipe_tower_y", "-") + "\\n")
if process.get("wipe_tower_y") == "220":
    (out / "plate_1.gcode").write_text({OFF_THE_BACK!r})
    (out / "result.json").write_text(json.dumps({{"error_string": "Found G-code outside of the printable area.", "return_code": -104}}))
    sys.exit(1)
(out / a[a.index("--export-3mf") + 1]).write_text("sliced")
""")
        studio.chmod(0o755)
        bambu.STUDIO = studio
        self.stl = self.tmp / "part.stl"
        self.stl.write_text("solid x\nendsolid x\n")

    def tearDown(self):
        import os
        import shutil
        bambu.CACHE, bambu.STUDIO = self.cache, self.studio
        bambu.MACHINE, bambu.MODEL, bambu.NOZZLE = self.machine
        if self.saved is not None:
            os.environ["SWITCH_HEAVY"] = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def slice(self, tower_auto: bool):
        process = {"wipe_tower_x": "15", "wipe_tower_y": "220"}
        bambu.run_slicer([[(str(self.stl), 1)]], self.tmp / "out.gcode.3mf", process, [{}], False, False, tower_auto=tower_auto)

    @unittest.skipUnless(bambu.PROFILES.is_dir(), "needs Bambu Studio's presets")
    def test_an_auto_tower_off_the_bed_slices_again_moved_on(self):
        bambu.use_machine("p2s")
        self.slice(tower_auto=True)
        self.assertEqual((self.tmp / "calls").read_text().split(), ["220", "210.7"])
        self.assertEqual((self.tmp / "out.gcode.3mf").read_text(), "sliced")

    @unittest.skipUnless(bambu.PROFILES.is_dir(), "needs Bambu Studio's presets")
    def test_a_hand_placed_tower_fails_with_studios_reason(self):
        bambu.use_machine("p2s")
        with self.assertRaises(SystemExit) as failed:
            self.slice(tower_auto=False)
        self.assertIn("Found G-code outside of the printable area.", str(failed.exception.code))
        self.assertNotIn("T65535", str(failed.exception.code))
        self.assertEqual((self.tmp / "calls").read_text().split(), ["220"])
