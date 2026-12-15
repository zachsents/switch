//! What the kit asks of the app it's drawn in, for what only the app knows: a no-op or the plain
//! way by default, so an app outside the desktop needs none of it. The desktop installs its own
//! (`install`) before its first window: its pages (web views) under what floats, its shortcuts'
//! keys, its checked clipboard, and Windows' window drags.

use std::sync::OnceLock;

use gpui::{App, Bounds, Pixels, Window};

#[derive(Clone, Copy)]
pub struct Hooks {
    /// Something drawn over the window covers this box: what the app draws natively under it (a
    /// web view) hides there.
    pub cover: fn(Bounds<Pixels>, &Window, &App),
    /// Something small drawn over the window (a scroll thumb): this box is cut out of what the app
    /// draws natively under it, which stays.
    pub cut: fn(Bounds<Pixels>, &Window, &App),
    /// The keys a control shows beside it (`kit::keys`), by its name. By default the name itself:
    /// an app gives the glyphs (`⌘K`).
    pub keys_named: fn(&str) -> String,
    /// Copies words to the clipboard.
    pub copy_text: fn(&mut App, String),
    /// Starts dragging the window by the press under way.
    pub start_move: fn(&mut Window),
    /// Whether the event being handled is the left button dragged (a window drag starts only on one).
    pub left_dragging: fn() -> bool,
}

impl Default for Hooks {
    fn default() -> Self {
        Hooks {
            cover: |_, _, _| {},
            cut: |_, _, _| {},
            keys_named: |label| label.to_string(),
            copy_text: |cx, text| cx.write_to_clipboard(gpui::ClipboardItem::new_string(text)),
            start_move: |window| window.start_window_move(),
            left_dragging: crate::platform::left_dragging,
        }
    }
}

static HOOKS: OnceLock<Hooks> = OnceLock::new();

/// Installs the app's hooks, once, before anything is drawn; a second call changes nothing.
pub fn install(h: Hooks) {
    let _ = HOOKS.set(h);
}

/// The app's hooks, or the defaults.
pub fn hooks() -> Hooks {
    *HOOKS.get_or_init(Hooks::default)
}
