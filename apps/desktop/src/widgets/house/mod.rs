//! The house's parts: what a view's larger pieces are drawn with (`jot/parts.rs`, `jot/draw.rs`), as
//! DESIGN.md says, what they show already read. What they share is here: the figures at a line's end,
//! the marks, a span as a clock, a picture's shape.

pub mod controls;
pub mod diff;
pub mod document;
pub mod feed;
pub mod gallery;
pub mod layout;
pub mod lines;
pub mod model;
pub mod pick;
pub mod playback;
pub mod prose;
pub mod row;

use gpui::{Div, Hsla, ParentElement, Pixels, SharedString, Styled, div, px, svg};
use serde_json::Value;

use switch_ui::look::{Look, u};

/// Figures at a line's end: caption size, supporting ink, after the words.
pub fn data(words: impl Into<SharedString>, l: &Look) -> Div {
    div().ml_auto().flex_none().pl(u(12.)).text_size(u(11.)).line_height(u(14.)).text_color(l.ink2).whitespace_nowrap().child(words.into())
}

/// One of the house's marks, by name (`marks/<name>.svg`).
pub fn mark(name: &str, size: Pixels, color: Hsla) -> gpui::Svg {
    svg().path(format!("marks/{name}.svg")).flex_none().size(size).text_color(color)
}

/// Didn't go as expected: a red triangle, with its "!" when it's over 10 px.
pub use switch_ui::marks::warn;

/// A check mark, the select's: 12 px.
pub fn check_mark(color: Hsla) -> gpui::Svg {
    mark("check", px(12.), color)
}

/// A span as a clock: to the second, "4:05" or "1:04:05"; to the minute, "1:04".
pub fn span_of(ms: f64, minute: bool) -> String {
    let ms = ms.max(0.).trunc();
    if minute {
        let mins = (ms / 60_000.).round() as u64;
        return format!("{}:{:02}", mins / 60, mins % 60);
    }
    let s = (ms / 1000.) as u64;
    let (h, m, s) = (s / 3600, (s / 60) % 60, s % 60);
    if h > 0 { format!("{h}:{m:02}:{s:02}") } else { format!("{m}:{s:02}") }
}

/// A picture's width over its height, read from its header.
pub fn ratio_of(picture: &gpui::Image) -> Option<f32> {
    size_of(picture).map(|(w, h)| w as f32 / h as f32)
}

/// A picture's own size in pixels, read from its header.
pub fn size_of(picture: &gpui::Image) -> Option<(u32, u32)> {
    let (w, h) = image::ImageReader::new(std::io::Cursor::new(&picture.bytes)).with_guessed_format().ok()?.into_dimensions().ok()?;
    (w > 0 && h > 0).then_some((w, h))
}

/// A value as an object, else empty.
pub fn record(v: &Value) -> serde_json::Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}
