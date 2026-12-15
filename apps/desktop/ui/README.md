# switch-ui

Switch's design system, as the desktop app draws it (`apps/desktop/DESIGN.md`): the look (tokens,
inks, type), the theme and its presets, the kit's parts, the marks, selectable words and a
window's strip. The desktop is drawn with it, and any app that should look like it takes the same
crate, so there is one design system.

## Depending on it

A git dependency on this repository at a tag, with gpui and the UI SDK at the desktop's versions
(cargo takes one copy of each only when they match):

```toml
[dependencies]
switch-ui = { git = "https://github.com/zachsents/switch", tag = "switch-ui-v1" }
gpui = { git = "https://github.com/zed-industries/zed.git", rev = "2f808b3c2de049ecfdbad0fdb26763cebfcaa3b4" }
gpui_platform = { git = "https://github.com/zed-industries/zed.git", rev = "2f808b3c2de049ecfdbad0fdb26763cebfcaa3b4", features = ["font-kit"] }
ui-sdk = { git = "https://github.com/zachsents/ui-sdk-gpui", tag = "v0.5.0" }
```

Take the desktop's `[profile.dev]` too (`apps/desktop/Cargo.toml`): gpui is too slow unoptimized.

## Starting an app

```rust
use switch_ui::{follow, kit, look::Look, marks};

fn main() {
    gpui_platform::application().with_assets(marks::Assets).run(|cx| {
        ui_sdk::init("my-app", cx);
        // The user's Switch theme: the desktop's copy on this Mac, Default's while there's none,
        // read again whenever it changes. Sets the `Look` global.
        follow::init(cx);
        cx.bind_keys(kit::bindings());
        cx.open_window(Default::default(), |window, cx| {
            // In the theme, in this window's appearance, and again as it changes.
            follow::window(window, cx);
            cx.new(|_| MyView)
        })
        .unwrap();
    });
}
```

A view reads the look each frame (`let l = Look::get(cx);`) and styles from it: `l.bg`, `l.ink`,
`l.line1`, `u(13.)` for a length on the text size. An app with drawings of its own serves them
first and hands every other path to `marks::load`.

The theme is the desktop's to write; an app only reads it (`theme::kept_path`:
`$SWITCH_THEME_FILE`, else the live app's `gpui/gpui-theme.json` in its data folder).

## What's in it

- `look`: `Look` (the background, three lines and their widths, three inks, lamps, the go key,
  the key edges, zoom), `u`, `SIGN` / `SANS` / `MONO`, `tabular`, `inks`, `mix`, `contrast`, `hex`,
  `Station`.
- `theme`: `Theme`, `Side`, `Edge`, `Appearance`, `Size`, the presets (`PRESET_KEYS`, `preset`,
  `preset_theme`, `preset_of`, `preset_name`, `first`), `zoom_of`, and the kept copy (`kept_path`,
  `kept_path_of`, `read`, `kept`).
- `follow`: `init`, `init_at`, `window`, `restyle`, `theme`.
- `kit`: `button` in its looks (`Btn`: Key, Go, Danger, Flat, Plate, Row, Bare), `press`,
  `focusable`, `lit`, `wash`, `ring`, `outer_ring`; `segmented`, `tabs`, `select`, `pick` (`Opt`),
  `field`, `field_style`; `float`, `sheet`, `confirm`, `confirm_quiet`; `setting`, `controls`,
  `group`, `group_head`, `W40`, `W48`; `pane_scroll`, `scroll_quiet`; `spin`, `spun`; `keys`;
  `tip`, `tip_under`, `tip_under_at`; `selectable`, `selectable_all`, `selecting`; the text sizes
  (`caption`, `small`, `ui`, `read`, `data`); a window's strip (`drags`, `no_drag`, `lights`,
  `strip_end`, `caption_keys`, `hold`); `covering`, `cutting`, `fold`, `bindings`.
- `marks`: `hand`, `stop`, `warn`, `runner_mark`, `rested`, `ring`, `unread`, `arrow`, `check`,
  `updown`, `restart`, `caret`, `step_icon`, `blip`, `drawn`, and the drawings (`Assets`, `load`).
- `select`: `Sel`, `SelText`, `drag_anywhere`, and `Inline` / `Art` for what's set in words.
- `hooks`: what the desktop installs (its web views under what floats, its shortcuts, its copy,
  Windows' drags); an app needs none.
