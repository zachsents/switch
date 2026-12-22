//! The kit's controls and the house's parts, from a view's fields: each on the function its A2UI part
//! draws with, told what happened as an `Event`.

use std::collections::BTreeMap;
use std::rc::Rc;

use gpui::{AnyElement, App, Div, Entity, FontWeight, Hsla, InteractiveElement, IntoElement, MouseButton, ParentElement, SharedString, Stateful, StatefulInteractiveElement, Styled, Window, div, prelude::*, px, relative};
use serde_json::{Value, json};
use switch_ui::kit::{self, Btn, Seg};
use switch_ui::look::{Look, u};
use switch_ui::marks;
use switch_view::env::Spot;
use switch_view::event::Event;
use switch_view::view::*;
use ui_sdk::components::input::Input;

use super::draw::{self, DEEPEST, Pen, color, lay, rrggbb};
use super::opens::{self, Choice};
use crate::gallery;
use crate::model3d;
use crate::widgets::at::At;
use crate::widgets::basic::{controls, playback};
use crate::widgets::charts::{self, calendar, cartesian, data, donut, meter};
use crate::widgets::host::{Host, Source};
use crate::widgets::house::{self, diff, feed, lines, pick, row};
use crate::widgets::media::safe_url;
use crate::widgets::render::{self, Ctx};

/// The app's grey spinner, turning while it's drawn.
fn spinner(at: &At, ink: Option<Hsla>, window: &mut Window, cx: &mut App) -> AnyElement {
    at.tick(125, window, cx);
    let l = at.look;
    kit::spin(crate::nav::Beat::step(cx), &Look { ink3: ink.unwrap_or(l.ink3), ..l }).into_any_element()
}

// ---------------------------------------------------------------- keys and boxes

pub fn key(v: &View, p: &Pen, inner: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let Part::Key { look, size, latched, busy } = &v.part else { return div().id(p.id(&v.id, "box")) };
    let l = p.look;
    let on = !v.said.off;
    let id = p.id(&v.id, "box");
    let mut pen = inner.clone();
    pen.dir = Dir::Across;
    // Its words are its name: said once, by the key.
    pen.hushed = true;
    if *look == KeyLook::Bare {
        let kids = draw::kids(&v.kids, &pen, window, cx);
        return lay(div().id(id).flex().items_center().min_w_0().rounded(u(4.)), v, p).when(!on, |d| d.opacity(0.4)).when(on && !busy, |d| d.hover(kit::lit(&l)).active(|s| s.bg(l.hover))).when(*latched, |d| d.bg(l.hover)).children(kids);
    }
    let (btn, ink) = match look {
        KeyLook::Key => (Btn::Key, l.ink),
        KeyLook::Go => (Btn::Go, l.white),
        KeyLook::Danger => (Btn::Danger, l.red),
        _ => (Btn::Flat, l.ink2),
    };
    if v.style.paint.fg.is_none() {
        pen.ink = ink;
    }
    let mut d = kit::button(id, btn, on, &l);
    d = match size {
        KeySize::Small => d.h(u(18.)).px(u(5.)).gap(u(4.)).text_size(u(11.)).line_height(u(14.)),
        KeySize::Regular => d,
        KeySize::Large => d.h(u(28.)).px(u(12.)).text_size(u(13.)),
    };
    if *latched {
        d = if *look == KeyLook::Flat { d.bg(l.hover) } else { kit::latched(d, &l) };
    }
    // Its call is out: the spinner stands where its glyph does, before its words when it has none.
    let glyph = v.kids.iter().position(|k| matches!(k.part, Part::Icon { .. } | Part::Mark { .. }));
    let mut kids: Vec<AnyElement> = vec![];
    if *busy && glyph.is_none() {
        kids.push(spinner(&p.at(&v.id), (*look == KeyLook::Go).then_some(l.white), window, cx));
    }
    for (i, k) in v.kids.iter().enumerate() {
        kids.push(if *busy && glyph == Some(i) { spinner(&p.at(&v.id), (*look == KeyLook::Go).then_some(l.white), window, cx) } else { draw::view(k, &pen, window, cx) });
    }
    lay(d, v, p).children(kids)
}

/// A switch: a slot its slide stands in, at its end and in ink while it's on.
fn switch(id: gpui::ElementId, on: bool, l: &Look) -> Stateful<Div> {
    let l = *l;
    let ink = gpui::linear_gradient(180., gpui::linear_color_stop(l.ink.blend(l.bg.opacity(0.28)), 0.), gpui::linear_color_stop(l.ink, 0.7));
    kit::focusable(div().id(id), &l)
        .relative()
        .flex_none()
        .w(px(26.))
        .h(px(15.))
        .rounded_full()
        .border_1()
        .map(|d| if on { d.border_color(l.ink).bg(ink) } else { d.border_color(l.key_border).bg(l.key_pressed) })
        .shadow(kit::sunk(&l))
        .cursor_pointer()
        .child(
            div()
                .absolute()
                .top(px(1.))
                .map(|d| if on { d.right(px(1.)) } else { d.left(px(1.)) })
                .size(px(11.))
                .rounded_full()
                .border_1()
                .border_color(if on { l.ink } else { l.key_border })
                .bg(kit::key_fill(&l))
                .shadow(kit::raised(&l)),
        )
}

pub fn toggle(v: &View, p: &Pen) -> Stateful<Div> {
    let l = p.look;
    let id = p.id(&v.id, "box");
    let (d, value, role, now) = match &v.part {
        Part::Check { value, mixed, round } => {
            let d = if *round {
                controls::ring_box(id, *value, &l)
            } else if *mixed {
                controls::box_of(id, true, &l).child(div().w(px(7.)).h(px(1.5)).rounded_full().bg(l.bg))
            } else {
                controls::tick_box(id, *value, &l)
            };
            let now = if *mixed { gpui::Toggled::Mixed } else if *value { gpui::Toggled::True } else { gpui::Toggled::False };
            (d, *value, if *round { gpui::Role::RadioButton } else { gpui::Role::CheckBox }, now)
        }
        Part::Switch { value } => (switch(id, *value, &l), *value, gpui::Role::Switch, if *value { gpui::Toggled::True } else { gpui::Toggled::False }),
        _ => return div().id(id),
    };
    let (pen, view) = (p.clone(), v.id.clone());
    lay(d, v, p)
        .when(!p.hushed, |d| d.role(role).aria_label(v.said.label.clone()).aria_toggled(now))
        .when(v.said.off, |d| d.opacity(0.4))
        .when(!v.said.off, |d| {
            d.on_click(move |_, _, cx| {
                // The line it's on may be pressed too: once is enough.
                cx.stop_propagation();
                pen.send(&view, Event::Change { value: json!(!value) }, cx);
            })
        })
}

// ---------------------------------------------------------------- controls

/// A glyph or a color before a choice's words.
fn dress(o: &Opt, p: &Pen, size: f32) -> Option<AnyElement> {
    match (&o.swatch, &o.icon) {
        (Some(c), _) => Some(pick::dot(color(c), pick::dark(&rrggbb(c)), size * p.look.zoom, false, false, &p.look).into_any_element()),
        (_, Some((_, path))) => Some(draw::icon(path, size, None, false, p)),
        _ => None,
    }
}

/// A slider's figure at its most, for the drum's leading noughts: the figure's own words round `max`.
fn widest(figure: &str, max: f64) -> String {
    let from = figure.find(|c: char| c.is_ascii_digit()).unwrap_or(figure.len());
    let len = figure[from..].find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(figure.len() - from);
    let places = figure[from..from + len].split_once('.').map_or(0, |(_, d)| d.len());
    if len == 0 { figure.into() } else { format!("{}{max:.places$}{}", &figure[..from], &figure[from + len..]) }
}

/// A slider's place while it's held, before the widget has answered with its own.
#[derive(Default)]
struct Held(Option<f64>);

pub fn control(v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let at = p.at(&v.id);
    let label = match &v.part {
        Part::Select { placeholder, .. } if v.said.label.is_empty() => placeholder.clone(),
        _ => v.said.label.clone(),
    };
    let on = !v.said.off;
    let change = |value: Value| Event::Change { value };
    match &v.part {
        Part::Slider { label: named, figure, min, max, step, value, ticks } => {
            let drag = at.state("drag", window, cx, |_, cx| controls::Drag(false, cx.focus_handle()));
            let held = at.state("held", window, cx, |_, _| Held::default());
            let focus = drag.read(cx).1.clone();
            p.shared.focus.borrow_mut().insert(v.id.clone(), focus.clone());
            // Let go: where it was left is the one that counts.
            if !drag.read(cx).0
                && let Some(left) = held.read(cx).0
            {
                held.update(cx, |h, _| h.0 = None);
                let (p, id) = (p.clone(), v.id.clone());
                window.defer(cx, move |_, cx| p.send(&id, Event::Commit { value: number(left) }, cx));
            }
            let now = held.read(cx).0.unwrap_or(*value);
            let moved: Told<f64> = {
                let (p, id, drag, held) = (p.clone(), v.id.clone(), drag.clone(), held.clone());
                Rc::new(move |to, cx| {
                    let to = (to * 1e9).round() / 1e9;
                    let dragged = drag.read(cx).0;
                    if held.read(cx).0 != Some(to) {
                        if dragged {
                            held.update(cx, |h, cx| {
                                h.0 = Some(to);
                                cx.notify();
                            });
                        }
                        p.send(&id, Event::Change { value: number(to) }, cx);
                    }
                    if !dragged {
                        p.send(&id, Event::Commit { value: number(to) }, cx);
                    }
                })
            };
            let said = if named.is_empty() { if label.is_empty() { "Value" } else { &label } } else { named };
            let track = controls::track(at.id("thumb"), said, drag, focus, now, *min, *max, step.unwrap_or(0.), on, &l, moved, cx);
            let half = controls::SLIDE.0 / 2.;
            let track = if ticks.is_empty() {
                track
            } else {
                // Each word under its value, the ends' own kept inside the track.
                let span = (max - min).max(f64::EPSILON);
                let words = ticks.iter().map(|(at, w)| {
                    let f = (((at - min) / span) as f32).clamp(0., 1.);
                    div().absolute().left(relative(f)).ml(px(half - f * half * 2.)).child(div().ml(px(-60.)).w(px(120.)).flex().justify_center().child(w.clone()))
                });
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().flex().child(track))
                    .child(div().relative().w_full().h(u(14.)).text_size(u(11.)).line_height(u(14.)).text_color(l.ink3).children(words))
                    .into_any_element()
            };
            let line = controls::slid(named, figure, &widest(figure, *max), track, &l);
            if ticks.is_empty() { line.into_any_element() } else { line.h_auto().items_start().pb(u(2.)).into_any_element() }
        }
        Part::Segmented { options, value, strip } => {
            let segs = options.iter().map(|o| Seg { value: o.value.clone(), label: o.label.clone(), dress: dress(o, p, 14.), bare: o.swatch.is_some() || o.label.is_empty(), off: o.off || !on }).collect();
            let (pen, id) = (p.clone(), v.id.clone());
            // More than fit scroll sideways, never cut.
            let handle = p.shared.scroll_of(&format!("{}:strip", v.id));
            let drawn = kit::strip(at.tag("strip"), label, segs, value, *strip, &l, move |to, _, cx| pen.send(&id, change(json!(to)), cx), window, cx);
            crate::follow::across(div().id(at.id("strip-room")).max_w_full().min_w_0(), &handle).on_scroll(crate::app::sideways(Some(handle.clone()))).pb(px(2.)).flex().when(*strip, |d| d.px(u(8.)).pt(u(6.)).pb(u(7.))).child(drawn).into_any_element()
        }
        Part::Select { options, value, placeholder, many, find } => {
            let plain = !many && options.iter().all(|o| o.icon.is_none() && o.swatch.is_none() && o.sub.is_empty());
            let (pen, id) = (p.clone(), v.id.clone());
            if plain {
                let list: Vec<kit::Opt> = options.iter().map(|o| kit::Opt { value: o.value.clone(), label: o.label.clone(), group: Some(o.group.clone()).filter(|g| !g.is_empty()), disabled: o.off }).collect();
                // With nothing chosen, the kit's trigger says the value itself: what to choose.
                let now = value.first().filter(|v| options.iter().any(|o| o.value == **v)).cloned().unwrap_or_else(|| placeholder.clone());
                let chose = move |to: &str, _: &mut Window, cx: &mut App| pen.send(&id, change(json!(to)), cx);
                let drawn = if *find { kit::pick(at.tag("select"), label, list, &now, on, chose, window, cx) } else { kit::select(at.tag("select"), label, list, &now, on, chose, window, cx) };
                return div().flex().min_w_0().child(drawn).into_any_element();
            }
            opens::choices(v, Choice { options, value, placeholder, many: *many, find: *find }, p, window, cx)
        }
        Part::When { value, date, time, min, max, placeholder } => {
            let (pen, id, now) = (p.clone(), v.id.clone(), value.clone());
            let set: Told<Value> = Rc::new(move |to, cx| {
                // To the minute, as Jot writes one.
                let to = to.as_str().map(|s| if s.contains('T') { s.chars().take(16).collect() } else { s.to_string() }).unwrap_or_default();
                // It says its own as it's first given it.
                if to != now {
                    pen.send(&id, Event::Change { value: json!(to) }, cx);
                }
            });
            controls::when(&at, String::new(), value.clone(), *date, *time, (min.clone(), max.clone()), placeholder, set, window, cx)
        }
        Part::Wheel { options, value } => wheel(v, options, value, p, window, cx),
        _ => div().into_any_element(),
    }
}

/// A whole number written as one.
pub fn number(v: f64) -> Value {
    if v.fract() == 0. && v.abs() < 9e15 { json!(v as i64) } else { json!(v) }
}

/// Five rows, the middle one chosen: the wheel turns it a row at a time, a press on a row brings it to
/// the middle, and so do the arrows.
fn wheel(v: &View, options: &[Opt], value: &str, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let at = p.at(&v.id);
    let now = options.iter().position(|o| o.value == value).unwrap_or(0);
    let gone = at.state("turn", window, cx, |_, _| 0f32);
    let go: Told<isize> = {
        let (p, id) = (p.clone(), v.id.clone());
        let values: Vec<(String, bool)> = options.iter().map(|o| (o.value.clone(), o.off)).collect();
        Rc::new(move |to, cx| {
            let to = to.clamp(0, values.len() as isize - 1) as usize;
            if let Some((v, false)) = values.get(to).filter(|_| to != now) {
                p.send(&id, Event::Change { value: json!(v) }, cx);
            }
        })
    };
    let rows: Vec<_> = (-2isize..=2).map(|d| {
        let i = now as isize + d;
        let o = (i >= 0).then(|| options.get(i as usize)).flatten();
        let go = go.clone();
        div()
            .id(at.id(&format!("row{d}")))
            .flex()
            .h(u(24.))
            .items_center()
            .justify_center()
            .gap(u(6.))
            .px(u(8.))
            .text_size(u(13.))
            .line_height(u(16.))
            .text_color(match d.abs() {
                0 => l.ink,
                1 => l.ink2,
                _ => l.ink3,
            })
            .when(d == 0, |d| d.bg(l.hover).rounded(u(4.)).font_weight(FontWeight::MEDIUM))
            .when(o.is_some() && d != 0 && !v.said.off, |d| d.cursor_pointer().on_click(move |_, _, cx| go(i, cx)))
            .children(o.map(|o| div().flex().items_center().gap(u(6.)).children(dress(o, p, 14.)).child(o.label.clone())))
    }).collect();
    let focus = p.shared.focus_of(&v.id, cx);
    let (turn, keys) = (go.clone(), go);
    let n = options.len() as isize;
    div()
        .id(at.id("wheel"))
        .w_full()
        .role(gpui::Role::Slider)
        .aria_label(v.said.label.clone())
        .aria_value(options.get(now).map(|o| o.label.clone()).unwrap_or_default())
        .rounded(u(4.))
        .when(!v.said.off, |d| {
            d.track_focus(&focus.tab_index(0).tab_stop(true))
                .focus_visible(move |s| s.shadow(kit::ring(&l)))
                .on_scroll(move |e, window, cx| {
                    let dy = f32::from(e.delta.pixel_delta(window.line_height()).y);
                    if dy == 0. {
                        return;
                    }
                    cx.stop_propagation();
                    let all = *gone.read(cx) - dy;
                    let steps = (all / 24.).trunc();
                    gone.update(cx, |g, _| *g = all - steps * 24.);
                    if steps != 0. {
                        turn(now as isize + steps as isize, cx);
                    }
                })
                .on_key_down(move |e, _, cx| {
                    let to = match e.keystroke.key.as_str() {
                        "down" | "right" => now as isize + 1,
                        "up" | "left" => now as isize - 1,
                        "pagedown" => now as isize + 5,
                        "pageup" => now as isize - 5,
                        "home" => 0,
                        "end" => n - 1,
                        _ => return,
                    };
                    cx.stop_propagation();
                    keys(to, cx);
                })
        })
        .flex()
        .flex_col()
        .children(rows)
        .into_any_element()
}

// ---------------------------------------------------------------- another widget

/// Another widget in its place, whichever format it comes in.
pub fn widget(v: &View, app: &str, name: &str, input: &Value, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    if app.is_empty() || name.is_empty() || p.depth >= DEEPEST || !cx.has_global::<crate::net::Net>() {
        return div().into_any_element();
    }
    let input = if input.is_object() { input.clone() } else { json!({}) };
    let key = house::layout::key_of(app, name, &input);
    let host = Host::entity(cx);
    let source = Source { app: app.into(), name: name.into(), input: Some(input), placement: None };
    host.update(cx, |h, cx| h.want(&key, source, cx));
    let mut slot = p.shared.nested.borrow_mut().remove(&v.id).flatten();
    let held = Host::held(&mut slot, &key, p.spot, p.depth + 1, cx);
    p.shared.nested.borrow_mut().insert(v.id.clone(), slot);
    if let Some(held) = held {
        return div().w_full().child(held).into_any_element();
    }
    let Some(surface) = host.read(cx).surface(&key) else { return div().into_any_element() };
    let mut ctx = Ctx::new(&key, surface, p.look);
    ctx.in_column = p.spot == Spot::Column;
    ctx.in_window = p.spot == Spot::Window;
    ctx.width = p.width;
    ctx.depth = p.depth + 1;
    render::surface(&ctx, window, cx)
}

// ---------------------------------------------------------------- the house's parts

/// What a Row says, its mark drawn.
fn line_of(r: &Row, at: &At, window: &mut Window, cx: &mut App) -> row::Line {
    row::Line {
        label: r.label.clone(),
        mark: r.mark.map(|m| draw::mark(m, 14., at, window, cx)),
        detail: r.detail.clone(),
        note: r.note.clone(),
        alert: r.alert,
        values: r.values.clone(),
        progress: r.progress.map(f64::from),
        ends: r.ends,
        url: r.href.clone(),
    }
}

/// What hears a control's new value.
type Told<T> = Rc<dyn Fn(T, &mut App)>;

/// Set was pressed: how its choices are put away once it's taken.
#[derive(Default)]
struct Setting(Option<Shut>);
type Shut = Rc<dyn Fn(&mut App)>;

fn picked(v: &View, k: &switch_view::view::Pick, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let at = p.at(&v.id);
    let setting = at.state("setting", window, cx, |_, _| Setting::default());
    if !k.busy && setting.read(cx).0.is_some() {
        // Taken, they close; refused, they stay with what went wrong.
        let close = setting.update(cx, |s, _| s.0.take());
        if let Some(close) = close.filter(|_| k.error.is_empty()) {
            window.defer(cx, move |_, cx| close(cx));
        }
    }
    let groups = k
        .groups
        .iter()
        .map(|g| pick::Group {
            key: g.key.clone(),
            label: g.label.clone(),
            choices: g
                .choices
                .iter()
                .map(|o| pick::Choice { value: o.value.clone(), label: if o.label.is_empty() { o.value.clone() } else { o.label.clone() }, color: rrggbb(o.swatch.as_deref().unwrap_or(&o.value)) })
                .collect(),
            swatches: g.swatches,
            custom: g.custom,
        })
        .collect();
    let (p1, id1, p2, id2) = (p.clone(), v.id.clone(), p.clone(), v.id.clone());
    let key = pick::Key {
        groups,
        current: k.groups.iter().map(|g| (g.key.clone(), g.now.trim_start_matches('#').to_uppercase())).collect::<BTreeMap<_, _>>(),
        title: k.title.clone(),
        label: k.label.clone(),
        swatch: k.swatch.as_deref().map(rrggbb).unwrap_or_default(),
        strong: k.strong,
        press: k.press,
        last: true,
        pending: k.busy,
        error: Some(k.error.clone()).filter(|e| !e.is_empty()),
        set: Rc::new(move |values, close, _, cx| {
            setting.update(cx, |s, _| s.0 = Some(close));
            p1.send(&id1, Event::Commit { value: Value::Object(values) }, cx);
        }),
        act: k.press.then(|| Rc::new(move |_: &mut Window, cx: &mut App| p2.send(&id2, Event::Commit { value: json!({}) }, cx)) as Rc<dyn Fn(&mut Window, &mut App)>),
    };
    pick::choosing(key, &at, window, cx)
}

/// An Entry's words, and which `seq` they were written at.
struct Writing {
    input: Entity<Input>,
    off: bool,
    placeholder: String,
    seq: u32,
}

pub fn house(v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let at = p.at(&v.id);
    let id = v.id.clone();
    match &v.part {
        Part::Pair { label, value, alert } => lines::pair(label.clone(), value.clone(), *alert, &at.look),
        Part::Row(r) => {
            let line = line_of(r, &at, window, cx);
            let head = row::head(line, false, &at, window, cx);
            if v.kids.is_empty() {
                return row::under(head, vec![]);
            }
            let ruled = v.kids.iter().any(|k| matches!(&k.part, Part::Pick(k) if !k.press));
            let of = house::layout::Cells { n: v.kids.len(), most: v.kids.len(), least: r.least * l.zoom, gap: 0., ruled, known: p.width, one: false };
            let kids = house::layout::cells(
                of,
                &at,
                |i, room, window, cx| {
                    let mut pen = p.clone();
                    pen.width = room.or(pen.width);
                    draw::view(&v.kids[i], &pen, window, cx)
                },
                window,
                cx,
            );
            row::under(head, vec![kids])
        }
        Part::Pick(k) => picked(v, k, p, window, cx),
        Part::Tick { label, detail, done, busy, error } => {
            let pen = p.clone();
            lines::ticked(label.clone(), if error.is_empty() { detail.clone() } else { error.clone() }, *done, *busy || v.said.off, move |_, cx| pen.send(&id, Event::Press { mods: vec![] }, cx), &at)
        }
        Part::Entry { placeholder, busy, error, seq } => {
            let first = lines::entry_options(placeholder, *busy);
            let state = at.state("entry", window, cx, |window, cx| Writing { input: cx.new(|cx| Input::new(first, window, cx)), off: *busy, placeholder: placeholder.clone(), seq: *seq });
            let input = state.read(cx).input.clone();
            if state.read(cx).off != *busy || state.read(cx).placeholder != *placeholder {
                state.update(cx, |s, _| {
                    s.off = *busy;
                    s.placeholder = placeholder.clone();
                });
                input.update(cx, |i, cx| i.set_options(lines::entry_options(placeholder, *busy), window, cx));
            }
            if state.read(cx).seq != *seq {
                state.update(cx, |s, _| s.seq = *seq);
                input.update(cx, |i, cx| i.clear(Default::default(), window, cx));
            }
            p.shared.focus.borrow_mut().insert(v.id.clone(), gpui::Focusable::focus_handle(input.read(cx).field().read(cx), cx));
            let (pen, words) = (p.clone(), input.clone());
            let submit = Rc::new(move |_: &mut Window, cx: &mut App| {
                let text = words.read(cx).get_value().trim().to_string();
                if !text.is_empty() {
                    pen.send(&id, Event::Commit { value: json!(text) }, cx);
                }
            });
            lines::written(&input, placeholder.clone(), *busy, Some(error.clone()).filter(|e| !e.is_empty()), submit, &at.look, cx)
        }
        Part::Diff { title, before, after, added, removed, prose, rows } => {
            let what = diff::Changes { title: title.clone(), added: added.unwrap_or(0.) as u64, removed: removed.unwrap_or(0.) as u64, before: before.clone(), after: after.clone(), prose: *prose };
            if p.spot != Spot::Window {
                let s = p.source.clone();
                let open = move |_: &mut Window, cx: &mut App| {
                    let view = crate::widgets::window::View { app: s.app.clone(), name: s.name.clone(), input: s.input.clone() };
                    crate::widgets::window::open(view, cx).detach();
                };
                return diff::closed(&what, open, &at);
            }
            div().size_full().child(diff::opened(&what, rows, &at, window, cx)).into_any_element()
        }
        Part::Gallery { slider, index } => {
            let parts = v
                .kids
                .iter()
                .map(|k| house::gallery::Part {
                    picture: match &k.part {
                        Part::Image { src, alt, .. } => safe_url(src, cx).map(|url| {
                            let name = house::gallery::name_of(&url, alt);
                            (url, name)
                        }),
                        _ => None,
                    },
                    video: matches!(k.part, Part::Video { .. }),
                })
                .collect();
            let (pen, kids) = (p.clone(), v.kids.clone());
            let other: house::gallery::Other = Rc::new(move |i, room, window, cx| {
                let mut pen = pen.clone();
                pen.dir = Dir::Down;
                pen.width = room.or(pen.width);
                draw::view(&kids[i], &pen, window, cx)
            });
            let pen = p.clone();
            let place = gallery::At { index: *index, moved: Rc::new(move |i, cx| pen.send(&id, Event::Change { value: json!(i) }, cx)) };
            house::gallery::shown(parts, if *slider { gallery::Mode::Slider } else { gallery::Mode::Strip }, Some(place), other, &at, window, cx)
        }
        Part::Meter { label, fill, figure, unit, cells, alert, ink, waiting } => {
            let of = meter::Level { label: label.clone(), fill: *fill, figure: figure.clone(), unit: unit.clone(), cells: *cells, alert: *alert, ink: p.ink_of(ink), waiting: *waiting };
            meter::level(of, &at, window, cx)
        }
        Part::Chart(c) => chart(v, c, p, window, cx).unwrap_or_else(|| div().into_any_element()),
        Part::Feed(f) => fed(v, f, p, window, cx),
        Part::Model(m) => model(v, m, p, window, cx),
        Part::Video { src, poster, captions, title, autoplay, muted, again } => {
            let Some(url) = played(src, cx) else { return div().into_any_element() };
            let plays = playback::Plays { autoplay: *autoplay && !p.still, muted: *muted, again: *again, captions: played(captions, cx).unwrap_or_default() };
            let (drawn, doing) = playback::watched(&url, played(poster, cx).as_deref(), &plays, &at, window, cx);
            tell(v, &doing, p, window, cx);
            div()
                .flex()
                .flex_col()
                .when(!title.is_empty(), |d| d.child(div().px(u(8.)).py(u(4.)).text_size(u(13.)).line_height(u(16.)).truncate().child(title.clone())))
                .child(drawn)
                .into_any_element()
        }
        Part::Audio { src, title, by } => {
            let Some(url) = played(src, cx) else { return div().into_any_element() };
            let about = [title, by].into_iter().filter(|w| !w.is_empty()).cloned().collect::<Vec<_>>().join(", ");
            let (drawn, doing) = playback::heard(&url, about, &at, window, cx);
            tell(v, &doing, p, window, cx);
            drawn
        }
        _ => div().into_any_element(),
    }
}

/// An address a player fetches itself: the web's, or the core's own with this app's leave in it.
fn played(src: &str, cx: &App) -> Option<String> {
    if src.starts_with('/') {
        let (route, query) = src.split_once('?').unwrap_or((src, ""));
        let query: Vec<(String, String)> = url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
        let query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        return cx.try_global::<crate::net::Net>()?.address(route, &query);
    }
    Some(src.to_string()).filter(|s| playback::playable(s))
}

/// A player that started, stopped, or couldn't play: said once as it changes.
fn tell(v: &View, now: &playback::Doing, p: &Pen, window: &mut Window, cx: &mut App) {
    let was = p.at(&v.id).state("played", window, cx, |_, _| (false, false));
    let (playing, failed) = *was.read(cx);
    if (playing, failed) == (now.playing, now.failed) {
        return;
    }
    was.update(cx, |w, _| *w = (now.playing, now.failed));
    let e = if now.failed && !failed { Event::Fault { message: "It couldn't be played".into(), line: None } } else { Event::Played { on: now.playing } };
    let (p, id) = (p.clone(), v.id.clone());
    window.defer(cx, move |_, cx| p.send(&id, e, cx));
}

fn model(v: &View, m: &Model, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let at = p.at(&v.id);
    if !cx.has_global::<crate::net::Net>() {
        return div().into_any_element();
    }
    let show = model3d::Show {
        material: Some(m.material.clone()).filter(|m| !m.is_empty()),
        color: m.color.as_deref().and_then(house::model::hex),
        layer: m.layer,
        up: m.up.chars().next().map(|c| c.to_ascii_lowercase()),
        spin: m.spin && !p.still,
    };
    // Shown another way, it's another view of the model: what it's made of is baked into it.
    let view = at.state(&format!("model:{show:?}"), window, cx, move |_, cx| model3d::new_widget_view(show, cx));
    let name = if m.name.is_empty() { "model.stl" } else { &m.name };
    model3d::widget_view(&view, &m.src, name, cx);
    view.update(cx, |v, _| v.set_asked(m.busy));
    house::model::studio(view, !m.error.is_empty(), &at.look, cx)
}

/// A live picture, its plate near its top and its band along its foot.
fn fed(v: &View, f: &Feed, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let at = p.at(&v.id);
    let ratio = if f.ratio > 0. { f.ratio } else { 16. / 9. };
    let (mut d, frame) = if f.src.is_empty() {
        let from = feed::From { app: p.app.to_string(), tool: f.tool.clone(), args: house::record(&f.args), every: f64::from(f.every) };
        let (frame, error) = if cx.has_global::<crate::net::Net>() || cfg!(feature = "shot") && std::env::var_os("SWITCH_GPUI_FEED").is_some() { feed::now(&from, &at, window, cx) } else { (None, None) };
        let size = frame.as_ref().map(|f| f.image.size(0));
        // What a press on it said is said alone: the two would meet on a short one.
        let error = error.filter(|_| f.error.is_empty());
        (feed::framed(frame, error, ratio, &p.look), size.map(|s| (s.width.0 as f32, s.height.0 as f32)))
    } else {
        let mut d = div().relative().w_full().overflow_hidden().bg(p.look.black);
        d.style().aspect_ratio = Some(ratio);
        (d.children(super::html::stream(v, f, p, window, cx)), None)
    };
    if !f.label.is_empty() && !p.hushed {
        d = d.child(div().id(at.id("said")).absolute().size_full().role(gpui::Role::Image).aria_label(f.label.clone()));
    }
    if f.inputs
        && let Some((w, h)) = frame
    {
        d = d.child(inputs(v, (w, h), p, cx));
    }
    let mut pen = p.clone();
    pen.look = row::on_picture(&p.look);
    pen.ink = pen.look.ink;
    let cut = !f.src.is_empty();
    if let Some(first) = v.kids.first() {
        let here = p.at(&first.id).in_look(pen.look);
        let plate = match &first.part {
            Part::Row(r) => {
                let line = line_of(r, &here, window, cx);
                row::head(line, true, &here, window, cx)
            }
            // Nothing on it now.
            Part::Flow { .. } if first.kids.is_empty() => div().into_any_element(),
            _ => div().flex().child(div().bg(pen.look.black).rounded_r(px(6.)).py(px(6.)).pl(px(14.)).pr(px(10.)).child(draw::view(first, &pen, window, cx))).into_any_element(),
        };
        d = d.child(div().absolute().top(px(8.)).left_0().right(px(8.)).child(div().relative().flex().when(cut, |d| d.child(crate::webview::cutting())).child(plate)));
    }
    // Over the picture's foot: a Row's cells packed along it, anything else as it is.
    let band: Vec<AnyElement> = v
        .kids
        .iter()
        .skip(1)
        .map(|k| match &k.part {
            Part::Row(r) if !k.kids.is_empty() => row::banded(k.kids.iter().map(|c| draw::view(c, &pen, window, cx)).collect(), r.least, &pen.look),
            _ => draw::view(k, &pen, window, cx),
        })
        .collect();
    // What the last press on it said went wrong, over them.
    let wrong = (!f.error.is_empty()).then(|| {
        let words = div().relative().bg(pen.look.black).rounded_r(px(6.)).px(u(8.)).py(u(4.)).min_w_0().text_size(u(12.)).line_height(u(16.)).text_color(pen.look.ink2);
        div().flex().pb(u(8.)).pr(u(8.)).child(words.when(cut, |d| d.child(crate::webview::cutting())).child(f.error.clone()))
    });
    d.when(!band.is_empty() || wrong.is_some(), |d| {
        let band = (!band.is_empty()).then(|| div().relative().flex().flex_col().bg(pen.look.black).when(cut, |d| d.child(crate::webview::cutting())).children(band));
        d.child(div().absolute().bottom_0().left_0().right_0().children(wrong).children(band))
    })
    .into_any_element()
}

/// The person's presses, wheel and keys on a feed, in its picture's own pixels.
fn inputs(v: &View, (w, h): (f32, f32), p: &Pen, cx: &mut App) -> AnyElement {
    let at = p.at(&v.id);
    let focus = p.shared.focus_of(&v.id, cx);
    let room = format!("{}:inputs", v.id);
    let to = {
        let (p, id, room) = (p.clone(), v.id.clone(), room.clone());
        // Where the pointer is on the picture, which covers its box.
        move |kind: &str, at: gpui::Point<gpui::Pixels>, more: Value, cx: &mut App| {
            let b = p.shared.box_of(&room).unwrap_or_default();
            let (bw, bh) = (f32::from(b.size.width).max(1.), f32::from(b.size.height).max(1.));
            let s = (bw / w).max(bh / h);
            let x = (f32::from(at.x - b.origin.x) - (bw - w * s) / 2.) / s;
            let y = (f32::from(at.y - b.origin.y) - (bh - h * s) / 2.) / s;
            let mut value = json!({ "kind": kind, "x": x.clamp(0., w).round(), "y": y.clamp(0., h).round() });
            if let (Value::Object(v), Value::Object(m)) = (&mut value, more) {
                v.extend(m);
            }
            p.send(&id, Event::Input { value }, cx);
        }
    };
    let (click, wheel) = (to.clone(), to);
    let (p2, id2) = (p.clone(), v.id.clone());
    let (shared, f2) = (p.shared.clone(), focus.clone());
    div()
        .id(at.id("inputs"))
        .absolute()
        .top_0()
        .left_0()
        .size_full()
        .cursor_pointer()
        .track_focus(&focus.tab_index(0).tab_stop(true))
        .child(gpui::canvas(move |b, _, _| { shared.boxes.borrow_mut().insert(room, b); }, |_, _, _, _| {}).size_full())
        .on_mouse_down(MouseButton::Left, move |e, window, cx| {
            window.focus(&f2, cx);
            click("click", e.position, json!({ "count": e.click_count }), cx);
        })
        .on_scroll(move |e, window, cx| {
            cx.stop_propagation();
            let d = e.delta.pixel_delta(window.line_height());
            wheel("wheel", e.position, json!({ "dx": -f32::from(d.x), "dy": -f32::from(d.y) }), cx);
        })
        .on_key_down(move |e, _, cx| {
            let k = &e.keystroke;
            // The window's own shortcuts stay its own.
            if k.modifiers.platform || k.modifiers.control || k.key == "tab" {
                return;
            }
            cx.stop_propagation();
            let value = match k.key_char.as_deref().filter(|c| !c.chars().any(char::is_control)) {
                Some(text) => json!({ "kind": "text", "text": text }),
                None => json!({ "kind": "key", "key": web_key(&k.key), "mods": super::on::mods(&k.modifiers) }),
            };
            p2.send(&id2, Event::Input { value }, cx);
        })
        .into_any_element()
}

/// A key as the web names it.
fn web_key(k: &str) -> String {
    match k {
        "up" | "down" | "left" | "right" => format!("Arrow{}{}", k[..1].to_uppercase(), &k[1..]),
        "pageup" => "PageUp".into(),
        "pagedown" => "PageDown".into(),
        k if k.len() > 1 => format!("{}{}", k[..1].to_uppercase(), &k[1..]),
        k => k.into(),
    }
}

// ---------------------------------------------------------------- charts

fn shown_of(s: &Shown) -> charts::Shown {
    let own = charts::Shown::default();
    charts::Shown {
        fig: charts::figures::Figures { prefix: s.prefix.clone(), suffix: s.suffix.clone(), fmt: s.fmt.clone() },
        height: s.height.unwrap_or(own.height),
        max: s.max,
        limit: s.limit,
        lit: s.lit,
        said: s.figures,
    }
}

fn series_of(all: &[Series], p: &Pen) -> Vec<data::Series> {
    all.iter().enumerate().map(|(i, s)| data::Series { name: s.name.clone(), color: p.ink_of(&s.ink).unwrap_or_else(|| data::color_of(&p.look, i)), values: s.values.clone() }).collect()
}

fn chart(v: &View, c: &Chart, p: &Pen, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let l = p.look;
    let at = &p.at(&v.id);
    match c {
        Chart::Bars { labels, series, stacked, horizontal, shown } => cartesian::bars(labels.clone(), series_of(series, p), *stacked, *horizontal, shown_of(shown), at, window, cx),
        Chart::Lines { labels, at: xs, ticks, series, filled, stacked, shown } => cartesian::lines(labels.clone(), xs.clone(), ticks.clone().unwrap_or_default(), series_of(series, p), *filled, *stacked, shown_of(shown), at, window, cx),
        Chart::Spark { values, ink, filled } => {
            let tall = match v.style.h {
                Some(Len::Pt(h)) => h,
                _ => 24.,
            };
            cartesian::spark(values.iter().flatten().copied().collect(), p.ink_of(ink).unwrap_or_else(|| data::first(&l)), *filled, tall * l.zoom, at, window, cx)
        }
        Chart::Donut { slices, shown } => {
            let slices = slices.iter().enumerate().map(|(i, s)| data::Slice { label: s.label.clone(), value: s.value, color: data::color_of(&l, i) }).collect();
            donut::donut(slices, shown_of(shown), at, window, cx)
        }
        Chart::Points { series, x_label, y_label, shown } => {
            let series = series
                .iter()
                .enumerate()
                .map(|(i, s)| data::Points { name: s.name.clone(), color: data::color_of(&l, i), points: s.points.iter().map(|(x, y, size)| data::Point { x: *x, y: *y, size: *size }).collect() })
                .collect();
            cartesian::points(series, x_label.clone(), y_label.clone(), shown_of(shown), at, window, cx)
        }
        Chart::Histogram { values, bins, shown } => cartesian::spread(values, bins.map(f64::from), shown_of(shown), at, window, cx),
        Chart::Days { days, shown } => {
            let days = days.iter().filter_map(|d| Some((chrono::NaiveDate::parse_from_str(&d.date, "%Y-%m-%d").ok()?, d.value))).collect();
            calendar::days_of(days, shown_of(shown), p.width, at, window, cx)
        }
        Chart::Svg { svg, w, h } => {
            // Drawn once for each drawing: gpui keeps what an image's bytes decode to.
            let sig = crate::widgets::page::sig_of(svg);
            let image = at.state(&format!("svg:{sig:x}"), window, cx, |_, _| std::sync::Arc::new(gpui::Image::from_bytes(gpui::ImageFormat::Svg, svg.clone().into_bytes()))).read(cx).clone();
            let mut d = div().w_full().max_w(u(*w));
            d.style().aspect_ratio = Some(w / h.max(1.));
            Some(d.child(gpui::img(image).size_full()).into_any_element())
        }
    }
}

/// A line's words in the kit's small heading.
pub fn heading(words: &str, l: &Look) -> Div {
    div().flex().h(u(24.)).items_center().px(u(8.)).text_size(u(11.)).line_height(u(14.)).font_weight(FontWeight::SEMIBOLD).text_color(l.ink3).child(SharedString::from(words.to_string()))
}

/// A line's check, or its room.
pub fn ticked(on: Option<bool>, l: &Look) -> Div {
    div().flex().w(u(12.)).flex_none().justify_center().when(on == Some(true), |d| d.child(marks::check(l.z(12.), l.ink)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_figure_at_its_most_has_the_figures_own_words() {
        assert_eq!(widest("5 nights", 14.), "14 nights");
        assert_eq!(widest("$1.50", 12.), "$12.00");
        assert_eq!(widest("40%", 100.), "100%");
        assert_eq!(widest("", 100.), "");
    }

    #[test]
    fn keys_go_to_a_feed_by_the_webs_names() {
        assert_eq!(web_key("up"), "ArrowUp");
        assert_eq!(web_key("pagedown"), "PageDown");
        assert_eq!(web_key("enter"), "Enter");
    }
}
