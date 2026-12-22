//! One gallery wherever several things show together: a message's or an ask's pictures, videos and
//! models (`attached.rs`), and the house's Gallery part, whose children are any parts, other widgets
//! among them (`widgets/house/gallery.rs`). Two modes:
//!
//! - A strip: one row that scrolls sideways, each at one height and its own width; when it holds
//!   more than it shows, its count under it ("3 pictures · 2 videos").
//! - A slider: one at a time in one frame, the same frame for each (the first picture's shape), so
//!   scrubbing a Z-stack never jumps; a track under it with its place ("12/40"). The track's drag,
//!   the arrows (once it's clicked), and a sideways swipe over the frame move it; the two each side
//!   are loaded ahead, and one not in yet keeps the last one drawn in its place. A double-click
//!   opens it full screen (`viewer.rs`).
//!
//! In a chat each is framed on its own with room between; in a widget's cell, edge to edge with a
//! hairline between.

use std::rc::Rc;

use gpui::{AnyElement, App, Entity, InteractiveElement, IntoElement, ParentElement, Pixels, ScrollHandle, SharedString, StatefulInteractiveElement, Styled, Window, canvas, div, prelude::*, px};

use switch_ui::look::{Look, u};
use crate::widgets::house::controls::{Drag, gallery_track};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Strip,
    Slider,
}

impl Mode {
    /// As it's written: `slider`, else a strip.
    pub fn of(s: &str) -> Mode {
        if s == "slider" { Mode::Slider } else { Mode::Strip }
    }
}

/// Where it sits: a chat's (on the user's side when `right`), or a widget's cell.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Place {
    Chat { right: bool },
    Cell,
}

/// What an item is, for the count.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Picture,
    Video,
    Model,
    Other,
}

/// How an item is drawn: at a height and its own width (a strip's), or filling the slider's frame.
#[derive(Clone, Copy, PartialEq)]
pub enum Fit {
    Strip(Pixels),
    Fill,
}

/// Item `i` drawn as it fits; none while it isn't in yet (a picture still decoding).
pub type Draw = Rc<dyn Fn(usize, Fit, &mut Window, &mut App) -> Option<AnyElement>>;
/// What item `i` does: loads ahead, or opens full screen.
pub type Each = Rc<dyn Fn(usize, &mut Window, &mut App)>;

pub struct Gallery {
    /// Its state's and its elements' key.
    pub key: SharedString,
    pub mode: Mode,
    pub place: Place,
    pub kinds: Vec<Kind>,
    /// A strip's height.
    pub high: Pixels,
    /// The slider's frame at most this wide; none, its whole width.
    pub widest: Option<Pixels>,
    /// The slider frame's width over height (its first picture's), once known.
    pub ratio: Option<f32>,
    pub draw: Draw,
    pub warm: Each,
    pub open: Option<Each>,
    /// The strip's.
    pub scroll: ScrollHandle,
    /// Where the slider is told it is, and who hears it move; none, it keeps that itself.
    pub at: Option<At>,
}

#[derive(Clone)]
pub struct At {
    pub index: usize,
    pub moved: Rc<dyn Fn(usize, &mut App)>,
}

/// Where a slider is, the one it last drew, how far a swipe has gone toward the next, and the
/// tallest it's drawn (a frame without a picture's shape keeps to it).
#[derive(Default)]
struct Scrub {
    at: usize,
    shown: Option<usize>,
    swipe: f32,
    tallest: f32,
    /// The place it was last told.
    told: Option<usize>,
}

/// How far a sideways swipe goes for each step, px.
const SWIPE_STEP: f32 = 24.;

fn counted(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// "3 pictures · 2 videos", each only when there are any; none when it holds other parts, which
/// show what they are.
pub fn count_of(kinds: &[Kind]) -> String {
    if kinds.contains(&Kind::Other) {
        return String::new();
    }
    let n = |k: Kind| kinds.iter().filter(|x| **x == k).count();
    [(Kind::Picture, "picture"), (Kind::Video, "video"), (Kind::Model, "model")]
        .into_iter()
        .filter(|(k, _)| n(*k) > 0)
        .map(|(k, w)| counted(n(k), w))
        .collect::<Vec<_>>()
        .join(" · ")
}

/// A picture's width over height.
pub fn ratio_of(source: &gpui::ImageSource) -> Option<f32> {
    match source {
        gpui::ImageSource::Render(r) => {
            let s = r.size(0);
            (s.width.0 > 0 && s.height.0 > 0).then(|| s.width.0 as f32 / s.height.0 as f32)
        }
        gpui::ImageSource::Image(i) => crate::widgets::house::ratio_of(i),
        _ => None,
    }
}

/// As wide as it may be: `widest` within its place, else its place's whole width.
fn wide<E: Styled>(d: E, widest: Option<Pixels>) -> E {
    match widest {
        Some(w) => d.w(w).max_w_full(),
        None => d.w_full(),
    }
}

fn figure(s: String, l: &Look) -> gpui::Div {
    div().flex_none().text_size(u(11.)).line_height(u(14.)).font_features(crate::chat_marks::tabular()).text_color(l.ink3).child(s)
}

pub fn draw(g: Gallery, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    if g.kinds.is_empty() {
        return div().into_any_element();
    }
    match g.mode {
        Mode::Strip => strip(g, l, window, cx),
        Mode::Slider => slider(g, l, window, cx),
    }
}

fn strip(g: Gallery, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let cell = g.place == Place::Cell;
    let tiles: Vec<AnyElement> = (0..g.kinds.len())
        .map(|i| {
            let drawn = (g.draw)(i, Fit::Strip(g.high), window, cx).unwrap_or_else(|| div().flex_none().h(g.high).w(g.high).into_any_element());
            div().flex_none().when(cell && i > 0, |d| d.border_l(px(l.w1)).border_color(l.line1)).child(drawn).into_any_element()
        })
        .collect();
    let over = g.scroll.max_offset().x > px(0.);
    let count = count_of(&g.kinds);
    let row = crate::follow::across(div().id(SharedString::from(format!("{}.row", g.key))).max_w_full().min_w_0().when(cell, |d| d.w_full()), &g.scroll)
        .on_scroll(crate::app::sideways(Some(g.scroll.clone())))
        .child(div().flex().flex_none().items_start().when(!cell, |d| d.gap(u(6.))).children(tiles));
    div()
        .flex()
        .flex_col()
        .max_w_full()
        .min_w_0()
        .gap(u(4.))
        .map(|d| match g.place {
            Place::Chat { right: true } => d.items_end().self_end(),
            Place::Chat { right: false } => d.items_start().self_start(),
            Place::Cell => d.w_full(),
        })
        .child(row)
        .when(over && !count.is_empty(), |d| d.child(figure(count, l).when(cell, |d| d.px(u(8.)).pb(u(6.)))))
        .into_any_element()
}

fn slider(g: Gallery, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let n = g.kinds.len();
    let cell = g.place == Place::Cell;
    let scrub: Entity<Scrub> = window.use_keyed_state(SharedString::from(format!("{}.scrub", g.key)), cx, |_, _| Scrub::default());
    let drag: Entity<Drag> = window.use_keyed_state(SharedString::from(format!("{}.drag", g.key)), cx, |_, cx| Drag(false, cx.focus_handle()));
    let focus = drag.read(cx).1.clone();
    if let Some(a) = &g.at
        && scrub.read(cx).told != Some(a.index)
    {
        scrub.update(cx, |s, _| {
            s.told = Some(a.index);
            s.at = a.index;
        });
    }
    let at = scrub.read(cx).at.min(n - 1);
    // The two each side, loaded ahead, so scrubbing finds them in.
    for i in at.saturating_sub(2)..(at + 3).min(n) {
        if i != at {
            (g.warm)(i, window, cx);
        }
    }
    let mut shown = (g.draw)(at, Fit::Fill, window, cx).map(|e| (e, at));
    if shown.is_none()
        && let Some(was) = scrub.read(cx).shown.filter(|s| *s < n && *s != at)
    {
        shown = (g.draw)(was, Fit::Fill, window, cx).map(|e| (e, was));
    }
    if let Some((_, i)) = &shown {
        let i = *i;
        scrub.update(cx, |s, _| s.shown = Some(i));
    }
    let step: Rc<dyn Fn(f64, &mut App)> = {
        let (scrub, moved) = (scrub.clone(), g.at.clone());
        Rc::new(move |v: f64, cx: &mut App| {
            let to = (v.round().max(0.) as usize).min(n - 1);
            if scrub.read(cx).at == to {
                return;
            }
            scrub.update(cx, |s, cx| {
                s.at = to;
                cx.notify();
            });
            if let Some(a) = &moved {
                (a.moved)(to, cx);
            }
        })
    };
    let radius = l.z(18.);
    let tallest = scrub.read(cx).tallest;
    let swipe = {
        let (scrub, step) = (scrub.clone(), step.clone());
        move |e: &gpui::ScrollEvent, window: &mut Window, cx: &mut App| {
            let d = e.delta.pixel_delta(window.line_height());
            if d.x.abs() <= d.y.abs() {
                return;
            }
            cx.stop_propagation();
            let (at, gone) = {
                let s = scrub.read(cx);
                (s.at, s.swipe - f32::from(d.x))
            };
            let steps = (gone / SWIPE_STEP).trunc();
            scrub.update(cx, |s, _| s.swipe = gone - steps * SWIPE_STEP);
            if steps != 0. {
                step(at as f64 + steps as f64, cx);
            }
        }
    };
    let click = {
        let (open, focus) = (g.open.clone(), focus.clone());
        move |e: &gpui::ClickEvent, window: &mut Window, cx: &mut App| {
            if e.click_count() >= 2
                && let Some(open) = &open
            {
                open(at, window, cx);
            } else {
                window.focus(&focus, cx);
            }
        }
    };
    // A frame without a picture's shape keeps to the tallest it's drawn, so scrubbing never jumps.
    let measure = (g.ratio.is_none()).then(|| {
        let scrub = scrub.clone();
        canvas(
            move |b, _, cx| {
                let h = f32::from(b.size.height);
                if h > scrub.read(cx).tallest + 0.5 {
                    let scrub = scrub.clone();
                    cx.defer(move |cx| scrub.update(cx, |s, cx| {
                        s.tallest = s.tallest.max(h);
                        cx.notify();
                    }));
                }
            },
            |_, _, _, _| {},
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full()
    });
    let frame = div()
        .id(SharedString::from(format!("{}.frame", g.key)))
        .relative()
        .map(|d| wide(d, g.widest))
        .overflow_hidden()
        .flex()
        .items_center()
        .justify_center()
        .map(|d| match g.ratio {
            Some(r) => d.aspect_ratio(r.clamp(0.4, 3.)),
            None => d.min_h(px(tallest)),
        })
        .when(!cell, |d| d.rounded(radius))
        .on_click(click)
        .on_scroll(swipe)
        .map(|d| match shown {
            Some((e, _)) => d.child(div().size_full().flex().items_center().justify_center().child(e)),
            None => d.child(div().size_full().min_h(g.high).bg(l.hover)),
        })
        .children(measure)
        .when(!cell, |d| d.child(div().absolute().inset_0().rounded(radius).border_1().border_color(l.line1)));
    let line = div()
        .flex()
        .items_center()
        .gap(u(10.))
        .map(|d| wide(d, g.widest))
        .when(cell, |d| d.px(u(8.)))
        .child(gallery_track(SharedString::from(format!("{}.thumb", g.key)).into(), drag, focus, at, n, l, step, cx))
        .child(figure(format!("{}/{n}", at + 1), l));
    div()
        .flex()
        .flex_col()
        .max_w_full()
        .gap(u(4.))
        .map(|d| match g.place {
            Place::Chat { right: true } => d.items_end().self_end(),
            Place::Chat { right: false } => d.items_start().self_start(),
            Place::Cell => d.w_full().pb(u(4.)),
        })
        .child(frame)
        .child(line)
        .into_any_element()
}
