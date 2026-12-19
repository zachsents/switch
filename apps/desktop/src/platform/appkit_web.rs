//! What AppKit does for a window on a Mac (and Win32 on a PC), in a browser: the page is the one
//! window, so there's no moving, hiding or fading it; the calls stay, doing nothing.

use gpui::Window;

pub fn still(_window: &Window) {}

pub fn hide(_window: &Window) {}

pub fn set_alpha(_window: &Window, _alpha: f64) {}

pub fn show(window: &Window) {
    window.activate_window();
}

pub fn visible(_window: &Window) -> bool {
    true
}

pub fn bottom(_window: &Window) -> Option<f64> {
    None
}

pub fn set_bottom(_window: &Window, _y: f64) {}

pub fn about() {}

pub fn set_appearance(_a: switch_ui::theme::Appearance) {}

pub fn bring_all_to_front() {}

pub fn app_name() -> String {
    "Switch".into()
}

pub fn keep_frames_through_full_screen() {}

pub fn left_dragging() -> bool {
    false
}

pub fn pointer_display() -> Option<u32> {
    None
}

/// The window in front: the page is the only one.
pub struct Front;

impl Front {
    pub fn now() -> Option<Self> {
        None
    }

    pub fn restore(&self) {}
}

pub fn hide_buttons(_window: &Window) {}

pub fn pointer() -> Option<(f64, f64)> {
    None
}

pub fn start_move(_window: &mut Window) {}

/// Runs `f` once the event under way is handled: on the page's next turn.
pub fn later(f: impl FnOnce() + 'static) {
    wasm_bindgen_futures::spawn_local(async move { f() });
}
