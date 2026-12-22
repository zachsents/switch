//! Cells in equal columns, as many as fit at their least width in the width they were last drawn at, row
//! after row; a short last row's cells share its width, so no cell is empty. And the key a widget drawn
//! in another's place is held under.

use std::hash::{DefaultHasher, Hash, Hasher};

use gpui::{AnyElement, App, IntoElement, ParentElement, Styled, Window, canvas, div, prelude::*, px};
use serde_json::Value;

use crate::widgets::at::At;

/// The width a grid was last drawn at, px; 0 before its first frame.
pub struct Width(pub f32);

/// How many columns a grid takes: as many as fit at `min` each, at most `most` and its children.
fn columns(width: f32, min: f32, most: usize, n: usize) -> usize {
    let fit = if min > 0. { (width / min).floor() as usize } else { most };
    fit.clamp(1, most.min(n.max(1)))
}

/// Cells in equal columns, as many as fit, row after row.
pub struct Cells {
    pub n: usize,
    /// At most this many side by side, each at least `least` px wide, `gap` px between them.
    pub most: usize,
    pub least: f32,
    pub gap: f32,
    /// A line between two, never round them.
    pub ruled: bool,
    /// How wide it is, when that's known before it's drawn; not known, one column when `one`.
    pub known: Option<f32>,
    pub one: bool,
}

/// Cell `i` drawn by `build`, given the room it has when that's known.
pub fn cells(of: Cells, here: &At, build: impl Fn(usize, Option<f32>, &mut Window, &mut App) -> AnyElement, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = here.look;
    let Cells { n, most, least, gap, ruled, .. } = of;
    let width = here.state("width", window, cx, |_, _| Width(0.));
    let drawn = width.read(cx).0;
    // Before its first frame: the width it's given, else one column in a space's widgets, else all.
    let known = if drawn > 0. { Some(drawn) } else { of.known };
    let cols = match known {
        Some(w) => columns(w + gap, least + gap, most, n),
        None if of.one => 1,
        None => most.min(n.max(1)),
    };
    let rows: Vec<AnyElement> = (0..n)
        .step_by(cols)
        .map(|from| {
            let to = (from + cols).min(n);
            let count = to - from;
            let cells: Vec<AnyElement> = (from..to)
                .map(|i| {
                    let room = known.map(|w| (w - gap * (count - 1) as f32) / count as f32);
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .when(ruled && i + 1 < to, |d| d.border_r(px(l.w1)).border_color(l.line1))
                        .child(build(i, room, window, cx))
                        .into_any_element()
                })
                .collect();
            div().flex().w_full().items_stretch().when(gap > 0., |d| d.gap(px(gap))).when(ruled && to < n, |d| d.border_b(px(l.w1)).border_color(l.line1)).children(cells).into_any_element()
        })
        .collect();
    let measure = canvas(
        move |bounds, _, cx| {
            let w = f32::from(bounds.size.width);
            if (w - width.read(cx).0).abs() > 0.5 {
                let width = width.clone();
                cx.defer(move |cx| {
                    width.update(cx, |s, cx| {
                        s.0 = w;
                        cx.notify();
                    })
                });
            }
        },
        |_, _, _, _| {},
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full();
    div().relative().flex().flex_col().w_full().when(gap > 0., |d| d.gap(px(gap))).child(measure).children(rows).into_any_element()
}

/// The key a widget drawn in another's place is held under, wherever it's drawn so (a Widget part,
/// an ask's): one widget for one app, name and input.
pub fn key_of(app: &str, name: &str, input: &Value) -> String {
    let mut h = DefaultHasher::new();
    input.to_string().hash(&mut h);
    format!("{app}/{name}@{:x}", h.finish())
}

