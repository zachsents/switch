//! `media.rs`'s calls where AVFoundation isn't (Windows): no player yet, so a video is its black
//! frame and a sound its empty line, as before the credential's in. A player there would be Media
//! Foundation's, its frames drawn as images.

use std::rc::Rc;

use gpui::{AnyElement, App, Entity, IntoElement, Render, Rems, Styled, Window, div, relative};

use switch_ui::look::{Look, u};

pub use crate::media_glyphs::glyph;

/// A video's frame: none are made here.
pub enum Frame {}

/// Draws a frame: there are none to draw.
pub fn surface(frame: Frame) -> gpui::Img {
    match frame {}
}

/// A player: none are made here.
#[allow(dead_code)]
pub struct Player {
    pub at: f64,
    pub length: f64,
    pub playing: bool,
}

#[allow(dead_code)]
impl Player {
    pub fn frame(&self) -> (Option<Frame>, Option<(f32, f32)>) {
        (None, None)
    }

    pub fn draw(_player: &Entity<Player>, _window: &mut Window, _cx: &mut App) {}

    pub fn toggle(&mut self, _cx: &mut gpui::Context<Self>) {}

    pub fn play(&mut self, _cx: &mut gpui::Context<Self>) {}

    pub fn pause(&mut self, _cx: &mut gpui::Context<Self>) {}

    pub fn seek(&mut self, _to: f64, _cx: &mut gpui::Context<Self>) {}
}

/// A video tile: its frame, black, 2:1 at its height (as a video element before it loads).
#[allow(clippy::too_many_arguments)]
pub fn video_tile(
    _route: &str,
    _kind: &str,
    _name: &str,
    frame_h: Rems,
    _on_open: Rc<dyn Fn(&mut Window, &mut App)>,
    _on_menu: Rc<dyn Fn(&mut Window, &mut App)>,
    window: &mut Window,
    cx: &mut App,
) -> AnyElement {
    let l = Look::get(cx);
    let h = frame_h.to_pixels(window.rem_size());
    let widest = u(420.).to_pixels(window.rem_size());
    div().flex_none().h(h).w((h * 2.).min(widest)).rounded(u(18.)).bg(l.black).into_any_element()
}

/// A sound's line, empty.
pub fn audio_player(_route: &str, _kind: &str, _name: &str, _on_menu: Rc<dyn Fn(&mut Window, &mut App)>, _window: &mut Window, cx: &mut App) -> AnyElement {
    let l = Look::get(cx);
    div().flex_none().h(u(40.)).w(u(320.)).max_w(relative(0.8)).rounded(u(18.)).border_1().border_color(l.line1).into_any_element()
}

pub fn video(_route: &str, _kind: &str, _name: &str, _cx: &mut App) -> Option<Entity<Player>> {
    None
}

pub fn controls(_player: &Entity<Player>, _l: &Look, _window: &mut Window, _cx: &mut App) -> Vec<AnyElement> {
    vec![]
}

pub fn pause_playing(_cx: &mut App) {}

/// `SWITCH_GPUI_LOOK_AT`'s window: nothing to look at here.
pub struct LookAt;

impl LookAt {
    pub fn open(_srcs: String, _cx: &mut App) {}
}

impl Render for LookAt {
    fn render(&mut self, _window: &mut Window, _cx: &mut gpui::Context<Self>) -> impl IntoElement {
        div()
    }
}
