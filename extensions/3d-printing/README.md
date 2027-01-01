# switch-ext-3d-printing

Bambu Lab printers on the LAN, and the only thing that talks to them: one MQTT session and one camera stream per printer. Live state, AMS filament, job control (and `skip`: one failed object stops printing while the rest go on, Bambu's `skip_objects` by the identify_ids the plate's slice_info lists), the whole print (slice, plate, check, plan, purge, upload, start, wait), timelapses, the chamber light kept on through a job, the camera's plate marker check on or off (`options`, or `resume` with `plateMarker`), a pause on 05008093 (nozzle silicone sleeve not installed, a false alarm on the P2S) resumed on its own, retried 3 times on ERROR STATE, and told as a pause only if it won't resume, job history and events for every job's start, pause, loss, end and timelapse, with printing and design rules (src/rules.md). Widgets: one per printer, its live camera (never an old frame) with its name and state laid on it, and under it every AMS slot and the external spool, each set from the widget (`set_filament`: what the slot holds, nothing moved), and under them its heaters (each nozzle, the bed, the chamber where it reports one) read in °C and °F and set from the widget (`heat`; a nozzle or the bed off mid-print asks to be set again), and while it's idle the extruder once a nozzle is hot (`extrude`) and the AMS's load and unload (`load`). Heat and the extruder go as G-code to a P1 and as Bambu's JSON commands (`set_nozzle_temp`, `set_bed_temp`, `set_ctt`, `set_extrusion_length`) to the H2 and P2S, which refuse hand-sent G-code; `printers.vitals` tells the heaters as they move. The swap offers what `stock` says is on hand first, then the usual types and colors, and any RRGGBB. Slicing, the check and print planning run in its own library, `lib/bambu.py`, which never connects to a printer.

A [Switch](https://switch.ax) extension, built on
[switch-ext-kit](../../packages/kit).

## Install

Ask Switch's agent to install `github:zachsents/switch` with path `extensions/3d-printing`, or add it in the desktop's
Extensions view (⌘K, Extensions). Switch runs it on the first machine with what it needs.

## Setup

On the machine that runs it:

- [uv](https://docs.astral.sh/uv/) and Bambu Studio in `/Applications` (or `$BAMBU_STUDIO`): the library
  slices with Studio's CLI and presets. ffmpeg for timelapse videos and for X1, H2 and P2S cameras
  (RTSPS on port 322, which the printer opens only while "LAN Only Liveview" is on).
- One `<id>.env` per printer in `~/.config/bambu` (or `$PRINTERS_CONFIG`), chmod 600:
  `BAMBU_HOST`, `BAMBU_SERIAL`, `BAMBU_ACCESS_CODE` (from the printer's screen) and `NAME` for
  what to call it (rename sets it). `add_printer` (name, host, serial, optional model; the access code is typed on a sealed card) adds one
  without a file and `remove_printer` forgets it; they are kept in `printers.json` in the extension's folder (0600),
  and it connects at once (its widget is listed from the next start). A file also adds one, at start; `discover` lists the printers on the LAN with their host and serial. A printer that
  moves (DHCP) and stays unreachable 10 minutes is found again by its serial and its file's host
  rewritten.
- `PRINTERS_TIMELAPSES`: colon-separated folders for timelapses. The first on a mounted, writable
  volume wins; the last is the fallback. Unset, they go in the extension's folder.
- If another job tracker reports a printer's outcomes, set `JOB_OUTCOMES=off` in that
  printer's file to omit duplicate completion/failure events. Status, progress, errors,
  cameras and Live Activities continue.
- The extension keeps, in its folder: each printer's last job (`jobs.json`), so a restart
  mid-print keeps its start, its duration and its plate's "Done" time and a job that ended while
  it was down is still reported; every job's history (`jobs.jsonl`, the `jobs` tool); recordings
  in progress (`timelapses.json`, carried on after a restart into the same frames); each printer's
  last spool (`last-spool.json`, for the purge after a spool change); and slicing scratch (`work/`).
- The print watcher (`src/watch.ts`): while a job runs it takes a camera frame every
  `PRINTERS_WATCH_MINUTES` (default 3) and sends it, with the print's first frame and its last two,
  the layer and the plate's objects, to a cheap vision model (`PRINTERS_WATCH_SCREEN`); only when that
  sees something off do the same frames go to a stronger one (`PRINTERS_WATCH_JUDGE`), and when that
  one is sure, to a second opinion (`PRINTERS_WATCH_SECOND`). A failure the judge is sure of that the
  second opinion agrees with, or that the judge is sure of on `PRINTERS_WATCH_STRIKES` checks in a
  row (default 2), skips the failed
  object on a plate of several labelled objects, or else pauses the job, puts up one card (urgent when
  it paused, Resume or Stop on it) with the frames, and records `printers.watch_caught`. A stray string,
  a fallen support twig or a hidden view is never a failure. `PRINTERS_WATCH=log` judges and keeps
  verdicts without acting; `off` stops it. A printer's `WATCH_NOTE` (in its env file) says what's in
  its view that isn't a print. Every verdict is kept with its frames in `watch/` (frames of checks
  that didn't act for 14 days); `watch` answers frames, checks and dollars per day. The models are
  the core's (`models/see`, through the gateway), so the extension holds no key.
- A print's milestones (`src/milestones.ts`) are `printers.milestone` events for the work that watches it, no model
  involved: started, first_layer (layer 2 begun and 3 minutes of printing, with two camera frames 10 s apart),
  paused (30 s, and nothing recovering it), error (a print error, or an HMS code marked fatal or serious, while still
  printing), stalled (no layer, percent or minute left moved for 15 minutes; 45 before the first layer), offline (no
  word for 5 minutes), camera (no fresh picture for 10 minutes, looked at every 5), finished and failed. Each is told
  once: what was told is kept with the job (`told` in `jobs.json`) and each event's id is its job's and milestone's,
  so a report repeated or a restart tells nothing twice, and what happened while the extension was down is told when
  it's back. `print` answers with the `watch` to set on them: one expectation lasts the print, and steady printing
  wakes nothing.
- `printers.heartbeat` comes from the ticker that steps the printers, every 5 minutes and at once
  when `failing` changes: what's wrong now (a printer's session down a minute for a reason other
  than nothing answering, work on a printer's reports that threw, finding moved printers), or null.
  A printer that answers nothing is off, not failing. Each printer's state is in its facts.
- A print's Live Activity shows in the space of the work that sent it (kept with the job), else
  the space holding that printer's widget, else Home.
- Running uses one activity slot per printer. On reconnect, a running printer replaces
  that slot, and a job kept as running that the printer isn't printing now is ended (finished or failed as
  the printer says, else stopped); an idle printer's ended print isn't ended again.
- Commands reach real printers only with `PRINTERS_COMMANDS=on`; `PRINTERS_SIM=on` runs two
  simulated printers instead.
- The machine running it must provide `lan:printers` (`provides` in `~/.switch/config.json`).
- Env for the extension (`PRINTERS_COMMANDS`, `PRINTERS_TIMELAPSES`) goes in `~/.switch/config.json`
  under `extensionOptions.printers.env`.

## Develop

```sh
bun install
bun run check
bun start   # serves MCP on stdio
```

## iPhone

`ios/` is Printing for iPhone (SwiftUI, XcodeGen). It reaches this extension through Switch's core,
calling the same tools an agent does. `sh ios/build.sh` installs it on a paired iPhone;
`--simulator` builds it for the simulator. Team, bundle id prefix and the core's address come from
the environment or a `deploy.local` (`ios_team`, `ios_bundle_prefix`, `ios_core`), never the source.
