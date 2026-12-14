# Puts the controls' proof views into the base's tree (run from the repository's root after the
# base's apps/ are checked out), so "before" draws the same sheet with the base's controls.
import sys
from pathlib import Path
kind = sys.argv[1]
if kind == "desktop":
    p = Path("apps/desktop/src/widgets/basic/mod.rs"); s = p.read_text()
    if "controls_shot" not in s:
        s = s.replace('#[cfg(feature = "shot")]\npub mod gallery;\n', '#[cfg(feature = "shot")]\npub mod gallery;\n#[cfg(feature = "shot")]\npub mod controls_shot;\n', 1)
        p.write_text(s)
    p = Path("apps/desktop/src/main.rs"); s = p.read_text()
    if "controls_shot" not in s:
        s = s.replace('        widgets::basic::gallery::diff_shot(cx);\n', '        widgets::basic::gallery::diff_shot(cx);\n        #[cfg(feature = "shot")]\n        widgets::basic::controls_shot::shot(cx);\n', 1)
        p.write_text(s)
    assert "controls_shot" in Path("apps/desktop/src/main.rs").read_text()
else:
    p = Path("apps/iphone/Switchboard/SwitchboardApp.swift"); s = p.read_text()
    if "controlsFixture" not in s:
        s = s.replace('        } else if let path = UserDefaults.standard.string(forKey: "widgetFixture") {', '        } else if let path = UserDefaults.standard.string(forKey: "controlsFixture") {\n          ControlsFixture(path: path)\n        } else if let path = UserDefaults.standard.string(forKey: "widgetFixture") {', 1)
        p.write_text(s)
    assert "controlsFixture" in Path("apps/iphone/Switchboard/SwitchboardApp.swift").read_text()
print("patched", kind)
