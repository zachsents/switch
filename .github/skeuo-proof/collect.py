# The controls proof's pictures, from a "Controls proof" run: downloads its artifacts, puts each
# control's before and after side by side (Mac: light and dark, at rest and held; iPhone: each
# appearance whole), and says for each held control whether holding it changed what's drawn.
#
#   python3 -I .github/skeuo-proof/collect.py <run-id> <out-dir>
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

run, out = sys.argv[1], Path(sys.argv[2])
raw = out / "raw"
if not raw.exists():
    subprocess.run(["gh", "run", "download", run, "-R", "zachsents/switch", "-D", str(raw)], check=True)

ZOOM = 3
GAP = 8
# The Mac sheet's cells (controls_shot.rs: a 480-wide column each, light then dark; rows of 40 from 16).
MAC = {
    "keys": (8, 12, 470, 60),
    "segmented": (8, 54, 200, 98),
    "slider": (8, 96, 470, 138),
    "boxes": (8, 136, 470, 260),
    "chips-buttons": (8, 256, 470, 340),
}
HELD = {"key": (8, 12, 120, 60), "send": (118, 12, 230, 60), "slider": (90, 96, 470, 138)}


def shot(side: str, name: str) -> Image.Image | None:
    found = list(raw.glob(f"desktop-{side}/**/controls-{name}.png"))
    return Image.open(found[0]).convert("RGB") if found else None


def zoom(im: Image.Image) -> Image.Image:
    return im.resize((im.width * ZOOM, im.height * ZOOM), Image.NEAREST)


def stack(images: list[Image.Image], across: bool) -> Image.Image:
    w = sum(i.width for i in images) + GAP * (len(images) - 1) if across else max(i.width for i in images)
    h = max(i.height for i in images) if across else sum(i.height for i in images) + GAP * (len(images) - 1)
    sheet = Image.new("RGB", (w, h), (255, 0, 255))
    at = 0
    for i in images:
        sheet.paste(i, (at, 0) if across else (0, at))
        at += (i.width if across else i.height) + GAP
    return sheet


def crop(im: Image.Image, box: tuple[int, int, int, int], dark: bool) -> Image.Image:
    dx = 480 if dark else 0
    return im.crop((box[0] + dx, box[1], box[2] + dx, box[3]))


report = []
for scheme, dark in (("light", False), ("dark", True)):
    rows = []
    for control, box in MAC.items():
        pair = [shot(side, "rest") for side in ("before", "after")]
        if all(pair):
            rows.append(stack([zoom(crop(p, box, dark)) for p in pair], across=True))
    for control, box in HELD.items():
        pair = [shot(side, f"{control}-{scheme}") for side in ("before", "after")]
        if all(pair):
            rows.append(stack([zoom(crop(p, box, dark)) for p in pair], across=True))
        rest, held = shot("after", "rest"), shot("after", f"{control}-{scheme}")
        if rest and held:
            change = sum(ImageStat.Stat(ImageChops.difference(crop(rest, box, dark), crop(held, box, dark))).mean) / 3
            report.append(f"mac {scheme} {control} held: {'changes' if change > 0.5 else 'NO CHANGE'} ({change:.2f})")
    if rows:
        stack(rows, across=False).save(out / f"mac-{scheme}.png")

for scheme in ("light", "dark"):
    pair = [list(raw.glob(f"phone-{side}/**/phone-{side}-{scheme}.png")) for side in ("before", "after")]
    if all(pair):
        ims = [Image.open(p[0]).convert("RGB") for p in pair]
        whole = stack(ims, across=True)
        whole.resize((whole.width // 2, whole.height // 2)).save(out / f"iphone-{scheme}.png")

print("\n".join(report) or "no held shots")
print("sheets:", " ".join(sorted(str(p) for p in out.glob("*.png"))))
