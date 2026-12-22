//! How full something is (`meter.tsx`): a line with its label, a track filled to `value` of `max`
//! (100), and the figure (with a prefix or suffix, else the share). The fill is the first series'
//! color, square where it starts and rounded at its end; the track the lightest step of its hue. A Jot
//! widget's may be in cells, in a color of its own, worth a look (its triangle, its fill red) or
//! waiting (a piece of it crossing the track), and with no label and no figure it's the track alone.

use gpui::{AnyElement, App, Hsla, IntoElement, ParentElement, Styled, Window, div, px, relative};
use serde_json::Value;

use super::data;
use super::figures::{figure, percent};
use crate::widgets::at::At;
use crate::widgets::palette;
use crate::widgets::render::Ctx;

/// The track's height, and its end's radius.
const TRACK: f32 = 6.;
const END: f32 = 3.;

/// What a meter says.
#[derive(Clone, Default)]
pub struct Level {
    pub label: String,
    /// 0 to 1.
    pub fill: f32,
    pub figure: String,
    /// Smaller, after the figure.
    pub unit: String,
    pub cells: u32,
    pub alert: bool,
    pub ink: Option<Hsla>,
    pub waiting: bool,
}

pub fn meter(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let value = data::number_of(&ctx.scope.prop(c, "value"))?;
    // `max` as the original takes it: as written (`?? 100`), divided as JavaScript divides.
    let max = c.get("max").filter(|m| !m.is_null()).map(super::figures::number_of).unwrap_or(100.);
    let fig = super::figures::figures_of(c);
    let words = if fig.prefix.is_empty() && fig.suffix.is_empty() { percent(value / max) } else { figure(value, &fig) };
    Some(level(Level { label: ctx.scope.text(c, "label"), fill: (value / max).clamp(0., 1.) as f32, figure: words, ..Level::default() }, &ctx.at(c), window, cx))
}

pub fn level(m: Level, here: &At, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = here.look;
    let ink = if m.alert { l.red } else { m.ink.unwrap_or(data::first(&l)) };
    // The track in its fill's own hue: the scale's lightest step, or the fill's color washed.
    let under = if m.alert || m.ink.is_some() { ink.opacity(if l.dark { 0.3 } else { 0.22 }) } else { palette::scale(&l, 1) };
    let end = |d: gpui::Div| d.rounded_r(l.z(END));
    let share = m.fill.clamp(0., 1.);
    let track = div().relative().flex_1().min_w(l.z(48.)).h(l.z(TRACK));
    let track = if m.waiting {
        // A quarter of it, crossing every second and a half.
        here.tick(50, window, cx);
        let at = (crate::time::now_ms() % 1500.) as f32 / 1500.;
        let (from, to) = (at * 1.25 - 0.25, at * 1.25);
        end(track.bg(under)).child(div().absolute().top_0().h_full().left(relative(from.max(0.))).w(relative(to.min(1.) - from.max(0.))).rounded(l.z(END)).bg(ink))
    } else if m.cells > 0 {
        let n = m.cells;
        let full = (share * n as f32).round() as u32;
        // One at least, when there's any at all.
        let full = if share > 0. { full.max(1) } else { 0 };
        track.flex().gap(px(1.5)).children((0..n).map(|i| div().flex_1().h_full().rounded(px(1.)).bg(if i < full { ink } else { under })))
    } else {
        end(track.bg(under)).when(share > 0., |d| d.child(end(div().absolute().top_0().left_0().h_full().w(relative(share)).min_w(l.z(END)).bg(ink))))
    };
    if m.label.is_empty() && m.figure.is_empty() && !m.alert {
        return div().flex().w_full().child(track).into_any_element();
    }
    let words = div().flex_none().text_size(l.z(11.)).line_height(l.z(14.)).text_color(if m.alert { l.ink } else { l.ink2 });
    div()
        .flex()
        .h(l.z(24.))
        .items_center()
        .gap(l.z(10.))
        .px(l.z(8.))
        .text_size(l.z(13.))
        .line_height(l.z(16.))
        .text_color(l.ink)
        .font_features(super::parts::tnum())
        .when(m.alert, |d| d.child(switch_ui::marks::warn(px(14.), &l)))
        .when(!m.label.is_empty(), |d| d.child(div().flex_none().w(relative(0.25)).min_w(l.z(64.)).truncate().child(super::parts::said(here.id("label"), m.label.clone()))))
        .child(track)
        .when(!m.figure.is_empty(), |d| {
            d.child(if m.unit.is_empty() {
                words.child(super::parts::said(here.id("figure"), m.figure.clone()))
            } else {
                words
                    .flex()
                    .items_baseline()
                    .child(super::parts::said(here.id("figure"), m.figure.clone()))
                    .child(div().text_size(l.z(10.)).text_color(l.ink3).child(super::parts::said(here.id("unit"), m.unit.clone())))
            })
        })
        .into_any_element()
}

use gpui::prelude::FluentBuilder;
