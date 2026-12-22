//! The house's Row (the desktop's `widgets/row.tsx`): a line with its live mark, name and what's
//! under it, data at the end, a progress rule along the bottom and a countdown to `endsAt`; its
//! children below, one equal column each, tucked under it. With a `url`, the whole line opens it in
//! the browser. A detail said short shows its `note`, the whole of it, while the pointer is over it.
//! In a column with a live picture (a camera and its printer), the line is the picture's name plate
//! (black, flush left near the top, rounded at the right, the name in the sign face and where it's
//! at after it; none with nothing to say) and what it holds a black band along the picture's foot,
//! its cells packed at their own width (at least its `min`), wrapping; the column stacks each Row's plate and
//! band.

use gpui::{AnyElement, App, FontWeight, InteractiveElement, IntoElement, ParentElement, StatefulInteractiveElement, Styled, Window, div, prelude::*, px, relative};
use serde_json::Value;

use switch_ui::look::{Look, SIGN, u};
use switch_ui::marks;
use crate::time::now_ms;
use crate::widgets::at::At;
use crate::widgets::basic::{data, span_of, warn};
use crate::widgets::render::{Ctx, Plate};

/// The look on a picture: black, the inks white.
pub fn on_picture(l: &Look) -> Look {
    let w = l.white;
    Look { bg: l.black, ink: w, ink2: w.opacity(0.8), ink3: w.opacity(0.55), line1: w.opacity(0.22), line2: w.opacity(0.45), hover: w.opacity(0.18), ..*l }
}

/// A line as it's drawn, its mark made already.
#[derive(Default)]
pub struct Line {
    pub label: String,
    pub mark: Option<AnyElement>,
    pub detail: String,
    pub note: String,
    pub alert: bool,
    pub values: Vec<String>,
    pub progress: Option<f64>,
    pub ends: Option<f64>,
    pub url: String,
}

impl Line {
    fn says(&self) -> bool {
        self.mark.is_some() || self.ends.is_some() || !self.label.is_empty() || !self.detail.is_empty() || self.values.iter().any(|v| !v.is_empty())
    }
}

/// A line's mark, by its name.
pub fn marked(name: &str, here: &At, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let l = here.look;
    Some(match name {
        "running" => here.runner(window, cx),
        "needsYou" => marks::hand(px(14.), &l).into_any_element(),
        "stop" => marks::stop(px(14.), &l).into_any_element(),
        "warn" => warn(px(14.), &l).into_any_element(),
        _ => return None,
    })
}

pub fn row(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    if ctx.plate == Plate::Under {
        return band(c, ctx, window, cx);
    }
    let plate = ctx.plate == Plate::Tab;
    let mut here = ctx.at(c);
    if plate {
        here.look = on_picture(&ctx.look);
    }
    let line = Line {
        label: ctx.scope.text(c, "label"),
        mark: marked(&ctx.scope.text(c, "mark"), &here, window, cx),
        detail: ctx.scope.text(c, "detail"),
        note: ctx.scope.text(c, "note"),
        alert: ctx.scope.flag(c, "alert"),
        values: ctx.scope.prop(c, "values").as_array().map(|a| a.iter().map(crate::a2ui::words_of).collect()).unwrap_or_default(),
        progress: ctx.scope.prop(c, "progress").as_f64(),
        ends: ctx.scope.prop(c, "endsAt").as_f64(),
        url: ctx.scope.text(c, "url"),
    };
    let kids = if plate { vec![] } else { ctx.scope.children(c, "children") };
    let head = head(line, plate, &here, window, cx);
    if plate {
        return head;
    }
    let cells = ctx.build_all(&kids, true, window, cx);
    under(head, cells)
}

/// The line itself: in a widget's cell, or (`plate`, `here`'s look the picture's) a live picture's
/// name plate, nothing when it has nothing to say.
pub fn head(line: Line, plate: bool, here: &At, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = here.look;
    if line.ends.is_some() {
        here.tick(30_000, window, cx);
    }
    if plate && !line.says() {
        return div().into_any_element();
    }
    let named = line.label.clone();
    // The name takes its room before the detail does, and is cut only where the line itself ends.
    let label = div()
        .min_w_0()
        .map(|d| if plate { d.flex_none() } else { d.flex_initial() })
        .truncate()
        .map(|d| if plate { d.font_family(SIGN).text_size(u(15.)).line_height(u(15.)).font_weight(FontWeight::BOLD).child(line.label.to_uppercase()) } else { d.font_weight(FontWeight::MEDIUM).child(line.label) });
    let detail = div()
        .id(here.id("detail-words"))
        .min_w_0()
        .map(|d| if plate { d.flex_initial() } else { d.flex_1() })
        .truncate()
        .text_size(u(12.))
        .line_height(u(16.))
        .text_color(if line.alert && !plate { l.ink } else { l.ink2 })
        .child(line.detail);
    // The note, the detail in full, under it while the pointer is over it.
    let detail = if line.note.is_empty() { detail } else { switch_ui::kit::tip_under_at(detail.cursor_default(), &format!("{:?}", here.id("detail")), line.note, 14., window, cx) };
    let mut head = div()
        .relative()
        .flex()
        .items_center()
        .gap(u(8.))
        .text_size(u(13.))
        .line_height(u(16.))
        .text_color(l.ink)
        .children(line.mark)
        .child(label)
        .child(detail)
        .children(line.values.into_iter().map(|v| data(v, &l)))
        .children(line.ends.map(|e| data(span_of(e - now_ms(), true), &l)));
    head = if plate {
        head.max_w_full().min_w_0().pt(px(6.)).pb(px(6.)).pr(px(10.)).pl(px(14.)).rounded_r(px(6.)).bg(l.black)
    } else {
        head.h(u(24.))
            .px(u(8.))
            .children(line.progress.map(|p| div().absolute().bottom_0().left_0().h(px(2.)).w(relative((p.clamp(0., 100.) / 100.) as f32)).bg(l.ink)))
    };
    // On a picture, the plate sits flush left, short of its right edge; the next one under it.
    let head = if plate { div().max_w_full().pb(px(4.)).flex().child(head) } else { head };
    if line.url.is_empty() {
        return head.into_any_element();
    }
    // The whole line a key (Base UI's Button): Tab, Space and Enter open it too, named as the line.
    let open = line.url;
    switch_ui::kit::focusable(div().id(here.id("open")).role(gpui::Role::Button).aria_label(named), &l)
        .relative()
        .hover(switch_ui::kit::lit(&l))
        .active(|s| s.bg(l.hover))
        .on_click(move |_, _, cx| cx.open_url(&open))
        .child(head)
        .into_any_element()
}

/// What a line holds, tucked under it, one equal column each.
pub fn under(head: AnyElement, cells: Vec<AnyElement>) -> AnyElement {
    let any = !cells.is_empty();
    let under = any.then(|| div().flex().mt(u(-4.)).children(cells.into_iter().map(|b| div().flex_1().min_w_0().child(b))));
    div().flex().flex_col().when(any, |d| d.pb(u(6.))).child(head).children(under).into_any_element()
}

/// What a Row on a picture holds, along its foot: each cell at its own width (never under its
/// `min`), as many to a line as fit, packed from the left a little apart.
fn band(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let kids = ctx.scope.children(c, "children");
    if kids.is_empty() {
        return div().into_any_element();
    }
    let l = on_picture(&ctx.look);
    let mut k = ctx.clone();
    k.look = l;
    k.plate = Plate::Off;
    let least = c.get("min").and_then(Value::as_f64).map_or(0., |m| m.max(1.) as f32);
    // Each drawn as a line's last: no rule after it, its own padding between them.
    let cells = kids.iter().map(|ch| k.for_child(ch, true, true).build(ch, window, cx)).collect();
    banded(cells, least, &l)
}

/// Cells along a picture's foot, each never under `least` wide.
pub fn banded(cells: Vec<AnyElement>, least: f32, l: &Look) -> AnyElement {
    let cells = cells.into_iter().map(|c| div().flex_none().min_w(u(least)).max_w_full().child(c));
    div().flex().flex_wrap().px(u(6.)).bg(l.black).children(cells).into_any_element()
}
