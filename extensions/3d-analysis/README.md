# switch-ext-3d-analysis

3D analysis of parts and models: printability geometry, FEA and CFD on rented Hetzner boxes, photoreal Blender renders, and sizes measured off a listing's photos.

A [Switch](https://switch.ax) extension: a Python MCP server (`sbmcp.py`, Switchboard appendages merged into one) that Switch runs through [switch-ext-kit](../../packages/kit)'s shim. Its tools show as `analysis_<tool>`.

- Mesh (`mesh.py`): `report`, `section`, `view`, `layers`, `supports`, `support_model`, `convert`, `scene`, `coupon`, `variants`, `drawing`, and `set_spec` / `spec` / `verify` for a job's sliced plates. It also writes `~/.local/bin/mesh-python`, a Python with the same pinned geometry packages.
- FEA (`fea_*`): gmsh and CalculiX on a temporary Hetzner box.
- CFD (`cfd_*`): an OpenFOAM case matrix on a temporary Hetzner box; `cfd_keep` moves a live study's keep and delete-by (and its box's label).
- Capacity: the Hetzner account's shared and dedicated core limits are shared by every box. A `cfd_start` or `fea_run` refused for one first tries a type of the same cores and memory in the other pool, else waits in line (state `waiting`, `wait_hours`, 6 by default) and rents its box itself once there's room; that's no failure. `cfd_delete`/`fea_delete` take a waiting study out of the line.
- Box (`box_*`): one plain temporary Ubuntu 24.04 box for heavy work (a build, a lint). `box_start` rents it (cpx41 by default, delete-by 4 h, at most 24 h) or reuses the live one, `box_send` rsyncs a folder to it, `box_run` runs a command (up to 20 min), `box_status` and `box_delete` (which checks Hetzner holds nothing of it).
- Render (`render`, `render_scenes`): Blender Cycles in a standard scene, with an optional AI print-look pass.
- Photos (`photos`, `measure`, `look`): a listing's photos and a part's size measured off a photo.
- Part (`part`, `part_set`, and its `part` widget): a parametric model live. Its params file's knobs (a number with `min` and `max`, a boolean, a word with `choices`) are sliders, toggles and choices under a 3D view; each change is built by its build script (`<python> build.py params.json out.stl`) in a warm builder (`part_zygote.py`), kept by its values, and swapped in place. What the user lands on comes as `analysis.part`; `part_set` sets values for them.

`fea_run`, `fea_add`, `cfd_start`, `cfd_add`, `cfd_extend`, `cfd_keep` and `box_start` rent or keep a paid box, so they speak for the user. The background loop only watches, fetches results and deletes the extension's own boxes once they're done or past their delete-by.

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/3d-analysis`, or add it in the desktop's Extensions view (⌘K, Extensions). Switch runs it on an always-on machine (`always-on`): its background loop deletes the Hetzner boxes it rented once they're done or past their delete-by, so it shouldn't sleep. macOS or Linux; on Linux a few things are less (below).

## Setup

The machine must have:

- `uv` (`brew install uv`; on Linux `curl -LsSf https://astral.sh/uv/install.sh | sh`, into `~/.local/bin`, no sudo). Mesh builds its pinned environment (trimesh with Embree, numpy, scipy, shapely, matplotlib, manifold3d, cascadio...) with it on first start, and photo work on a Mac adds pyobjc's Vision and Quartz to it.
- Blender (`brew install --cask blender`), for `render` and for reading .blend, FBX and USD files in `convert` and `scene`. It's found at config's `blender`, else `/Applications` or `~/Applications`' Blender.app, else `blender` on PATH, else `/opt/homebrew/bin`, `~/.local/bin`, `/snap/bin`, `/usr/local/bin`, `/usr/bin` (`scenes.PLACES`).
- `ssh`, `ssh-keygen`, `tar` and `rsync`, for the Hetzner boxes (macOS has them; so does Ubuntu).

On Linux, without sudo: unpack the official tarball (`blender-<version>-linux-x64.tar.xz` from download.blender.org) under `~/.local/opt` and put a `~/.local/bin/blender` that runs it. Blender links libGL, and even `-b` wants an EGL context, so a machine without them (a server Ubuntu: no `libgl1`, `libegl1`, Mesa) needs them too: `apt-get download libglvnd0 libgl1 libglx0 libopengl0 libegl1 libegl-mesa0 libglx-mesa0 libgl1-mesa-dri mesa-libgallium libgbm1 libdrm2 libllvm<n> ...` (whatever `apt-cache depends` lists that isn't installed), `dpkg -x` each into a folder beside Blender, and have the wrapper set `LD_LIBRARY_PATH` to its `usr/lib/x86_64-linux-gnu`, `__EGL_VENDOR_LIBRARY_DIRS` to its `usr/share/glvnd/egl_vendor.d`, and `LIBGL_DRIVERS_PATH`/`GBM_BACKENDS_PATH` to `dri`/`gbm` under it.

What Linux does less: `render` runs Cycles on the CPU (no Metal; a preview shot took 2+ minutes on a 4-core NUC, a full one far longer); `photos` reads no text on a listing's photos (that's macOS Vision), so a drawing's printed sizes aren't picked up, though measuring off a photo works; `support_model` makes no `.usdz` (`usdzip` is macOS's), only the `.glb` and `.3mf`.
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
