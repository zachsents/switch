//! The house's Row (the desktop's `widgets/row.tsx`): a line with its live mark, name and what's
//! under it, data at the end, a progress rule along the bottom and a countdown to `endsAt`; its
//! children below, one equal column each, tucked under it. With a `url`, the whole line opens it in
//! the browser. A detail said short shows its `note`, the whole of it, while the pointer is over it.
//! In a column with a live picture (a camera and its printer), the line is the picture's name plate
//! (black, flush left near the top, rounded at the right, the name in the sign face and where it's
//! at after it; none with nothing to say) and what it holds a black band along the picture's foot,
//! wrapping to equal columns of at least its `min` (72 px; index.css); the column stacks each Row's plate and
//! band.

use gpui::{AnyElement, App, FontWeight, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled, Window, canvas, div, prelude::*, px, relative};
use serde_json::Value;

use crate::look::{Look, SIGN, u};
use crate::marks;
use crate::time::now_ms;
use crate::widgets::basic::{data, span_of, tick, warn};
use crate::widgets::house::runner;
use crate::widgets::house::layout::Width;
use crate::widgets::render::{Ctx, Plate};

/// The narrowest a cell of a band on a picture is, unless its Row says (`min`).
const CELL: f32 = 72.;

/// The look on a picture: black, the inks white.
pub fn on_picture(l: &Look) -> Look {
    let w = l.white;
    Look { bg: l.black, ink: w, ink2: w.opacity(0.8), ink3: w.opacity(0.55), line1: w.opacity(0.22), line2: w.opacity(0.45), hover: w.opacity(0.18), ..*l }
}

pub fn row(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    if ctx.plate == Plate::Under {
        return band(c, ctx, window, cx);
    }
    let plate = ctx.plate == Plate::Tab;
    let l = if plate { on_picture(&ctx.look) } else { ctx.look };
    let said = ctx.scope.text(c, "mark");
    let marked = matches!(said.as_str(), "running" | "needsYou" | "stop" | "warn");
    let mark = match said.as_str() {
        "running" => Some(runner(c, ctx, window, cx)),
        "needsYou" => Some(marks::hand(px(14.), &l).into_any_element()),
        "stop" => Some(marks::stop(px(14.), &l).into_any_element()),
        "warn" => Some(warn(px(14.), &l).into_any_element()),
        _ => None,
    };
    let ends = ctx.scope.prop(c, "endsAt").as_f64();
    let progress = ctx.scope.prop(c, "progress").as_f64();
    if ends.is_some() {
        tick(c, ctx, 30_000, window, cx);
    }
    let values: Vec<String> = ctx.scope.prop(c, "values").as_array().map(|a| a.iter().map(crate::a2ui::words_of).collect()).unwrap_or_default();
    let url = ctx.scope.text(c, "url");
    let note = ctx.scope.text(c, "note");
    let alert = ctx.scope.flag(c, "alert");
    // A plate with nothing to say isn't drawn.
    if plate && !marked && ends.is_none() && values.iter().all(String::is_empty) && ctx.scope.text(c, "label").is_empty() && ctx.scope.text(c, "detail").is_empty() {
        return div().into_any_element();
    }
    let kids = if plate { vec![] } else { ctx.scope.children(c, "children") };
    let label = div()
        .min_w_0()
        .flex_none()
        .truncate()
        .map(|d| if plate { d.font_family(SIGN).text_size(u(15.)).line_height(u(15.)).font_weight(FontWeight::BOLD).child(ctx.scope.text(c, "label").to_uppercase()) } else { d.font_weight(FontWeight::MEDIUM).child(ctx.scope.text(c, "label")) });
    let detail = div()
        .id(ctx.id(c, "detail-words"))
        .min_w_0()
        .map(|d| if plate { d.flex_initial() } else { d.flex_1() })
        .truncate()
        .text_size(u(12.))
        .line_height(u(16.))
        .text_color(if alert && !plate { l.ink } else { l.ink2 })
        .child(ctx.scope.text(c, "detail"));
    // The note, the detail in full, under it while the pointer is over it.
    let detail = if note.is_empty() { detail } else { crate::kit::tip_under_at(detail.cursor_default(), &format!("{:?}", ctx.id(c, "detail")), note.clone(), 14., window, cx) };
    let mut head = div()
        .relative()
        .flex()
        .items_center()
        .gap(u(8.))
        .text_size(u(13.))
        .line_height(u(16.))
        .text_color(l.ink)
        .children(mark)
        .child(label)
        .child(detail)
        .children(values.into_iter().map(|v| data(v, &l)))
        .children(ends.map(|e| data(span_of(e - now_ms(), true), &l)));
    head = if plate {
        head.max_w_full().min_w_0().pt(px(6.)).pb(px(6.)).pr(px(10.)).pl(px(14.)).rounded_r(px(6.)).bg(l.black)
    } else {
        head.h(u(24.))
            .px(u(8.))
            .children(progress.map(|p| div().absolute().bottom_0().left_0().h(px(2.)).w(relative((p.clamp(0., 100.) / 100.) as f32)).bg(l.ink)))
    };
    // On a picture, the plate sits flush left, short of its right edge; the next one under it.
    let head = if plate { div().max_w_full().pb(px(4.)).flex().child(head) } else { head };
    let head = if url.is_empty() {
        head.into_any_element()
    } else {
        // The whole line a key (Base UI's Button): Tab, Space and Enter open it too, named as the line.
        let open = url.clone();
        crate::kit::focusable(div().id(ctx.id(c, "open")).role(gpui::Role::Button).aria_label(ctx.scope.text(c, "label")), &l)
            .relative()
            .hover(crate::kit::lit(&l))
            .active(|s| s.bg(l.hover))
            .on_click(move |_, _, cx| cx.open_url(&open))
            .child(head)
            .into_any_element()
    };
    if plate {
        return head;
    }
    let under = (!kids.is_empty()).then(|| div().flex().mt(u(-4.)).children(ctx.build_all(&kids, true, window, cx).into_iter().map(|b| div().flex_1().min_w_0().child(b))));
    div().flex().flex_col().when(!kids.is_empty(), |d| d.pb(u(6.))).child(head).children(under).into_any_element()
}

/// What a Row on a picture holds, along its foot: one equal column each, or as many as fit at
/// `min` (`CELL`) each in the width it was last drawn at, row after row.
fn band(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let kids = ctx.scope.children(c, "children");
    if kids.is_empty() {
        return div().into_any_element();
    }
    let l = on_picture(&ctx.look);
    let mut k = ctx.clone();
    k.look = l;
    k.plate = Plate::Off;
    let n = kids.len();
    let width = ctx.state(c, "band", window, cx, |_, _| Width(0.));
    let drawn = width.read(cx).0;
    let known = if drawn > 0. { Some(drawn) } else { ctx.width };
    let least = c.get("min").and_then(Value::as_f64).map_or(CELL, |m| m.max(1.) as f32);
    let cols = known.map_or(n, |w| ((w / (least * l.zoom)).floor() as usize).clamp(1, n));
    let lines: Vec<AnyElement> = kids
        .chunks(cols)
        .map(|line| {
            let cells = k.build_all(line, true, window, cx).into_iter().map(|b| {
                let cell = div().min_w_0().child(b);
                if cols == n { cell.flex_1() } else { cell.flex_none().w(relative(1. / cols as f32)) }
            });
            div().flex().children(cells).into_any_element()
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
    div().relative().flex().flex_col().bg(l.black).child(measure).children(lines).into_any_element()
}
