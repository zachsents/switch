# switch-ext-3d-analysis

3D analysis of parts and models: printability geometry, FEA and CFD on rented Hetzner boxes, photoreal Blender renders, and sizes measured off a listing's photos.

A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`, Switchboard appendages merged into one) that Switch runs through [switch-ext-kit](../../packages/kit)'s shim. Its tools show as `analysis_<tool>`.

- Mesh (`mesh.py`): `report`, `section`, `view`, `layers`, `supports`, `support_model`, `convert`, `scene`, `coupon`, `variants`, `drawing`, and `set_spec` / `spec` / `verify` for a job's sliced plates. It also writes `~/.local/bin/mesh-python`, a Python with the same pinned geometry packages.
- FEA (`fea_*`): gmsh and CalculiX on a temporary Hetzner box.
- CFD (`cfd_*`): an OpenFOAM case matrix on a temporary Hetzner box; `cfd_keep` moves a live study's keep and delete-by (and its box's label).
- Capacity: the Hetzner account's shared and dedicated core limits are shared by every box. A `cfd_start` or `fea_run` refused for one first tries a type of the same cores and memory in the other pool, else waits in line (state `waiting`, `wait_hours`, 6 by default) and rents its box itself once there's room; that's no failure. `cfd_delete`/`fea_delete` take a waiting study out of the line.
- Box (`box_*`): one plain temporary Ubuntu 24.04 box for heavy work (a build, a lint). `box_start` rents it (cpx41 by default, delete-by 4 h, at most 24 h) or reuses the live one, `box_run` runs a command (up to 20 min), and with `folder` sends a worktree, installs its packages and fetches files back in the same call, `box_send` rsyncs a folder to it, `box_status` and `box_delete` (which checks Hetzner holds nothing of it).
- Memory on the box (`box_gate/`): every command there, `box_run`'s or over plain ssh with its key, goes through one gate. A heavy one starts when the memory it needs is free (`memory_gb`, else what that kind of run took in that folder before, else a guess), and waits in line and starts by itself otherwise. Each has a hard limit of its own, so one that takes too much is stopped alone and answers `killed_for_memory`. `box_status` shows what's running and waiting. A run that outlives its call ends as an `analysis.box_run` event.
- Render (`render`, `render_scenes`): Blender Cycles in a standard scene, with an optional AI print-look pass.
- Photos (`photos`, `measure`, `look`): a listing's photos and a part's size measured off a photo.
- Part (`part`, `part_set`, and its `part` widget): a parametric model live. Its params file's knobs (a number with `min` and `max`, a boolean, a word with `choices`) are sliders, toggles and choices under a 3D view; each change is built by its build script (`<python> build.py params.json out.stl`) in a warm builder (`part_zygote.py`), kept by its values, and swapped in place. What the user lands on comes as `analysis.part`; `part_set` sets values for them.

`fea_run`, `fea_add`, `cfd_start`, `cfd_add`, `cfd_extend`, `cfd_keep` and `box_start` rent or keep a paid box, so they speak for the user. The background loop only watches, fetches results and deletes the extension's own boxes once they're done or past their delete-by.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/3d-analysis`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it on an always-on Mac (`macos`, `always-on`): its background loop deletes the Hetzner boxes it rented once they're done or past their delete-by, so it shouldn't sleep, and its mesh jobs may each take up to 5 GB (`MESH_MAX_GB`), which a small server that also keeps Switch's core can't spare. A `support_model` past that runs again on a rented Hetzner box by itself, and its files come back here. Renders use Metal, photos read text with Vision and `support_model` makes a `.usdz`, all macOS's.

## Setup

The machine must have:

- `uv` (`brew install uv`). Mesh builds its pinned environment (trimesh with Embree, numpy, scipy, shapely, matplotlib, manifold3d, cascadio...) with it on first start, and photo work adds pyobjc's Vision and Quartz to it.
- Blender (`brew install --cask blender`), for `render` and for reading .blend, FBX and USD files in `convert` and `scene`. It's found at config's `blender`, else `/Applications` or `~/Applications`' Blender.app, else `blender` on PATH, else `/opt/homebrew/bin`, `~/.local/bin`, `/snap/bin`, `/usr/local/bin`, `/usr/bin` (`scenes.PLACES`).
- `ssh`, `ssh-keygen`, `tar` and `rsync`, for the Hetzner boxes (macOS has them).
- switch-ext-browser (`extensions/browser`), for `photos` on pages that turn curl away. It uses the user's own browser and never solves a human check.

Connections:

- Hetzner Cloud (`hetzner`, a key): an API token for the project boxes are rented in. FEA, CFD and box need it.
- AI Gateway (`ai-gateway`, a key): a Vercel AI Gateway key, for `render`'s `ai_look` (about $0.05-0.14 a shot). Without it, everything else still works.

A key kept from before connections moves in once: put `keys.json` (`{"hetzner": "…", "ai-gateway": "…"}`, 0600) in the extension's home; the first time one is needed it goes to the user's connections (account `default`) and leaves the file.

`config.json` in the extension's home, every key optional:

```json
{ "bed_mm": 256, "blender": "/Applications/Blender.app/Contents/MacOS/Blender", "results": "~/analysis-results" }
```

- `bed_mm`: the printer's bed, each way (default 256).
- `blender`: Blender's path, when it isn't in /Applications or on PATH.
- `part_python`: the Python a part's build script runs in (default: mesh-python).
- `part_cache_gb`: the most a part's built models keep on disk, the least recently used going first (default: 2).
- `results`: where FEA and CFD results land (`fea/<study>` and `cfd/<study>` under it). The default is `results/` in each part's home.

Everything else lives in the home too: each call's pictures and files (`mesh/out`, kept a week), render jobs, specs, studies, and the ssh key the boxes let in.
