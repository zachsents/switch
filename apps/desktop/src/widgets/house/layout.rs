//! Switch's layout parts. Grid lays its children in up to `columns` equal columns, as many as fit
//! at `min` px each (200) in the width it was last drawn at, row after row, a line-1 between cells;
//! a short last row's cells share its width, so no cell is empty. Widget draws another widget in
//! its place: its surface under a key of its own, loaded and refreshed by the host as anywhere it's
//! shown, so it stays live; nested at most four deep.

use std::hash::{DefaultHasher, Hash, Hasher};

use gpui::{AnyElement, App, IntoElement, ParentElement, Styled, Window, canvas, div, prelude::*, px};
use switch_view::env::Spot;
use serde_json::{Value, json};

use crate::widgets::at::At;
use crate::widgets::host::{Host, Source};
use crate::widgets::render::{self, Ctx};

/// How deep widgets nest in widgets.
pub const DEEPEST: u8 = 4;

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

pub fn grid(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let kids = ctx.scope.children(c, "children");
    let of = Cells {
        n: kids.len(),
        most: ctx.scope.number(c, "columns").unwrap_or(2.).clamp(1., 6.) as usize,
        least: ctx.scope.number(c, "min").filter(|m| *m > 0.).unwrap_or(200.) as f32 * ctx.look.zoom,
        gap: 0.,
        ruled: true,
        known: ctx.width,
        one: ctx.in_column,
    };
    cells(
        of,
        &ctx.at(c),
        |i, room, window, cx| {
            let mut child = ctx.for_child(&kids[i], true, false);
            child.width = room;
            child.build(&kids[i], window, cx)
        },
        window,
        cx,
    )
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

/// Where a Widget's surface comes from, and the key it's held under: `<app>/<name>@<input's hash>`,
/// so its presses go to its own app's tools.
fn source_of(c: &Value, ctx: &Ctx) -> Option<(String, Source)> {
    let app = ctx.scope.text(c, "app");
    let name = ctx.scope.text(c, "name");
    if app.is_empty() || name.is_empty() || ctx.depth >= DEEPEST {
        return None;
    }
    let input = match ctx.scope.prop(c, "input") {
        Value::Object(o) => Value::Object(o),
        _ => json!({}),
    };
    Some((key_of(&app, &name, &input), Source { app, name, input: Some(input), placement: None }))
}

/// The key a widget drawn in another's place is held under, wherever it's drawn so (a Widget part,
/// an ask's): one surface for one app, name and input.
pub fn key_of(app: &str, name: &str, input: &Value) -> String {
    let mut h = DefaultHasher::new();
    input.to_string().hash(&mut h);
    format!("{app}/{name}@{:x}", h.finish())
}

/// Its surface's own context, drawn where the Widget is.
fn inner(key: &str, surface: std::rc::Rc<crate::a2ui::Surface>, ctx: &Ctx) -> Ctx {
    let mut inner = Ctx::new(key, surface, ctx.look);
    inner.in_column = ctx.in_column;
    inner.in_window = ctx.in_window;
    inner.width = ctx.width;
    inner.depth = ctx.depth + 1;
    inner
}

pub fn widget(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let Some((key, source)) = source_of(c, ctx) else { return div().into_any_element() };
    let host = Host::entity(cx);
    host.update(cx, |h, cx| h.want(&key, source, cx));
    let slot = ctx.at(c).state("jot", window, cx, |_, _| None);
    let mut held = slot.read(cx).clone();
    let spot = if ctx.in_window { Spot::Window } else if ctx.in_column { Spot::Column } else { Spot::Chat };
    let drawn = Host::held(&mut held, &key, spot, ctx.depth + 1, cx);
    slot.update(cx, |s, _| *s = held);
    if let Some(h) = drawn {
        return div().w_full().child(h).into_any_element();
    }
    let Some(surface) = host.read(cx).surface(&key) else { return div().into_any_element() };
    let inner = inner(&key, surface, ctx);
    render::surface(&inner, window, cx)
}

/// Whether a Widget has something to show: its surface is in and draws something.
pub fn shows(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> bool {
    let Some((key, _)) = source_of(c, ctx) else { return false };
    if let Some(empty) = Host::entity(cx).read(cx).empty(&key, cx) {
        return !empty;
    }
    let Some(surface) = Host::entity(cx).read(cx).surface(&key) else { return false };
    !render::nothing(&inner(&key, surface, ctx), window, cx)
}
