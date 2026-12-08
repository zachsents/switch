//! Switch's layout parts. Grid lays its children in up to `columns` equal columns, as many as fit
//! at `min` px each (200) in the width it was last drawn at, row after row, a line-1 between cells;
//! a short last row's cells share its width, so no cell is empty. Widget draws another widget in
//! its place: its surface under a key of its own, loaded and refreshed by the host as anywhere it's
//! shown, so it stays live; nested at most four deep.

use std::hash::{DefaultHasher, Hash, Hasher};

use gpui::{AnyElement, App, IntoElement, ParentElement, Styled, Window, canvas, div, prelude::*, px};
use serde_json::{Value, json};

use crate::widgets::host::{Host, Source};
use crate::widgets::render::{self, Ctx};

/// How deep widgets nest in widgets.
const DEEPEST: u8 = 4;

/// The width a grid was last drawn at, px; 0 before its first frame.
pub struct Width(pub f32);

/// How many columns a grid takes: as many as fit at `min` each, at most `most` and its children.
fn columns(width: f32, min: f32, most: usize, n: usize) -> usize {
    let fit = if min > 0. { (width / min).floor() as usize } else { most };
    fit.clamp(1, most.min(n.max(1)))
}

pub fn grid(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let kids = ctx.scope.children(c, "children");
    let n = kids.len();
    let most = ctx.scope.number(c, "columns").unwrap_or(2.).clamp(1., 6.) as usize;
    let min = ctx.scope.number(c, "min").filter(|m| *m > 0.).unwrap_or(200.) as f32 * l.zoom;
    let width = ctx.state(c, "width", window, cx, |_, _| Width(0.));
    let drawn = width.read(cx).0;
    // Before its first frame: the width it's given, else one column in a space's widgets, else all.
    let known = if drawn > 0. { Some(drawn) } else { ctx.width };
    let cols = match known {
        Some(w) => columns(w, min, most, n),
        None if ctx.in_column => 1,
        None => most.min(n.max(1)),
    };
    let rows: Vec<AnyElement> = kids
        .chunks(cols)
        .enumerate()
        .map(|(r, row)| {
            let last_row = (r + 1) * cols >= n;
            let cells: Vec<AnyElement> = row
                .iter()
                .enumerate()
                .map(|(i, k)| {
                    let mut child = ctx.for_child(k, true, false);
                    child.width = known.map(|w| w / row.len() as f32);
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .when(i + 1 < row.len(), |d| d.border_r(px(l.w1)).border_color(l.line1))
                        .child(child.build(k, window, cx))
                        .into_any_element()
                })
                .collect();
            div().flex().w_full().items_stretch().when(!last_row, |d| d.border_b(px(l.w1)).border_color(l.line1)).children(cells).into_any_element()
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
    div().relative().flex().flex_col().w_full().child(measure).children(rows).into_any_element()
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
    let Some(surface) = host.read(cx).surface(&key) else { return div().into_any_element() };
    let inner = inner(&key, surface, ctx);
    render::surface(&inner, window, cx)
}

/// Whether a Widget has something to show: its surface is in and draws something.
pub fn shows(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> bool {
    let Some((key, _)) = source_of(c, ctx) else { return false };
    let Some(surface) = Host::entity(cx).read(cx).surface(&key) else { return false };
    !render::nothing(&inner(&key, surface, ctx), window, cx)
}
