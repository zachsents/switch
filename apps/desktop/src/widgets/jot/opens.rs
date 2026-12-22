//! What opens over a widget and what slides in it: a Popup by its first kid, a Menu and its submenus,
//! a Select's list when its choices are more than words, a dialog or a sheet from an edge, a Toast
//! along the window's foot, a Swipe's keys and a Pager. What floats is the kit's float, at once, never
//! a shadow. A Popup, a Modal and a Toast are open when the widget says so; a menu's place is the
//! window's own.

use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{Anchor, AnyElement, App, Bounds, Div, Entity, FocusHandle, FontWeight, InteractiveElement, IntoElement, KeyDownEvent, MouseButton, ParentElement, Pixels, Point, Stateful, StatefulInteractiveElement, Styled, Task, TouchPhase, Window, anchored, canvas, deferred, div, point, prelude::*, px, relative, size};
use serde_json::json;
use switch_ui::kit;
use switch_ui::look::{Look, u};
use switch_ui::marks;
use switch_view::event::Event;
use switch_view::view::*;
use ui_sdk::components::input::Input;

use super::draw::{self, Pen, color, rrggbb};
use super::keys;
use super::parts::{heading, ticked};
use crate::widgets::house::pick;

/// How long a pointer rests before a hover opens or shuts something.
const REST: Duration = Duration::from_millis(140);

pub fn draw(d: Stateful<Div>, v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    match &v.part {
        Part::Popup { open, side, align, hover, match_width, delay } => popup(d, v, (*open, *side, *align, *hover, *match_width), *delay, p, window, cx),
        Part::Menu { items, context } => menu(d, v, items, *context, p, window, cx),
        Part::Modal { open, kind, title, detail, free, .. } => modal(v, *open, *kind, title, detail, *free, p, window, cx),
        Part::Toast { open, ms } => toast(v, *open, *ms, p, window, cx),
        Part::Swipe { end, start } => swipe(d, v, end, start, p, window, cx),
        Part::Pager { index, per, down: false } => pager(d, v, *index, (*per).max(1), p, window, cx),
        Part::Pager { index, per, down: true } => stacked(d, v, *index, (*per).max(1), p, window, cx),
        _ => d,
    }
}

/// Its box in the window, kept under `key`.
fn placed(key: String, p: &Pen) -> impl IntoElement {
    let shared = p.shared.clone();
    canvas(move |b, _, _| { shared.boxes.borrow_mut().insert(key, b); }, |_, _, _, _| {}).absolute().top_0().left_0().size_full()
}

/// Which side of `by` something `size` big goes: the one asked for, or the other when it has no room
/// there and more across.
pub fn side_of(side: Side, by: Bounds<Pixels>, size: gpui::Size<Pixels>, view: gpui::Size<Pixels>) -> Side {
    let edge = px(8.);
    let (top, bottom, left, right) = (by.origin.y - edge, view.height - by.bottom() - edge, by.origin.x - edge, view.width - by.right() - edge);
    let (room, other, need, to) = match side {
        Side::Bottom => (bottom, top, size.height, Side::Top),
        Side::Top => (top, bottom, size.height, Side::Bottom),
        Side::Left => (left, right, size.width, Side::Right),
        Side::Right => (right, left, size.width, Side::Left),
    };
    if need > room && other > room { to } else { side }
}

/// Something floated by a box, 4 px from it, inside the window.
fn floating(by: Bounds<Pixels>, side: Side, align: Align, key: &str, content: AnyElement, p: &Pen, window: &Window) -> AnyElement {
    let kept = format!("{key}:float");
    let size = p.shared.box_of(&kept).map(|b| b.size).unwrap_or_default();
    let side = side_of(side, by, size, window.viewport_size());
    let gap = px(4.);
    let c = by.center();
    // Along the side: from its start, its middle or its end.
    let along = |start: (Anchor, Pixels), middle: (Anchor, Pixels), end: (Anchor, Pixels)| match align {
        Align::Center => middle,
        Align::End => end,
        _ => start,
    };
    let (anchor, at) = match side {
        Side::Bottom => {
            let (a, x) = along((Anchor::TopLeft, by.origin.x), (Anchor::TopCenter, c.x), (Anchor::TopRight, by.right()));
            (a, point(x, by.bottom() + gap))
        }
        Side::Top => {
            let (a, x) = along((Anchor::BottomLeft, by.origin.x), (Anchor::BottomCenter, c.x), (Anchor::BottomRight, by.right()));
            (a, point(x, by.origin.y - gap))
        }
        Side::Right => {
            let (a, y) = along((Anchor::TopLeft, by.origin.y), (Anchor::LeftCenter, c.y), (Anchor::BottomLeft, by.bottom()));
            (a, point(by.right() + gap, y))
        }
        Side::Left => {
            let (a, y) = along((Anchor::TopRight, by.origin.y), (Anchor::RightCenter, c.y), (Anchor::BottomRight, by.bottom()));
            (a, point(by.origin.x - gap, y))
        }
    };
    deferred(anchored().anchor(anchor).position(at).snap_to_window_with_margin(px(8.)).child(div().relative().child(placed(kept, p)).child(content))).with_priority(1).into_any_element()
}

// ---------------------------------------------------------------- popup

/// Where the pointer rests: on what opens it, or in what's open.
#[derive(Default)]
struct Resting {
    on: (bool, bool),
    wait: Option<Task<()>>,
}

fn popup(d: Stateful<Div>, v: &View, (open, side, align, hover, wide): (bool, Side, Align, bool, bool), delay: u32, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let key = format!("{}:by", v.id);
    let first = v.kids.first().map(|k| draw::view(k, p, window, cx));
    let opens = if delay == 0 { REST } else { Duration::from_millis(delay.into()) };
    let rest = at_rest(v, open, opens, p, window, cx);
    let mut d = d.child(div().relative().flex().flex_col().children(first).child(placed(key.clone(), p)));
    if hover {
        let rest = rest.clone();
        d = d.on_hover(move |on, _, cx| rest(0, *on, cx));
    }
    let Some(inside) = v.kids.get(1).filter(|_| open) else { return d };
    let by = p.shared.box_of(&key);
    if by.is_none() {
        // Open as it's first drawn: where its trigger is, is known once it's laid out.
        let me = p.me.clone();
        window.on_next_frame(move |_, cx| drop(me.update(cx, |_, cx| cx.notify())));
    }
    let by = by.unwrap_or_default();
    let mut pen = p.clone();
    pen.dir = Dir::Down;
    pen.ink = l.ink;
    let drawn = draw::view(inside, &pen, window, cx);
    let tall = window.viewport_size().height - px(16.);
    let (shared, me, id) = (p.shared.clone(), p.clone(), v.id.clone());
    let last = p.top.as_deref() == Some(v.id.as_str());
    let content = kit::float(&l)
        .id(p.id(&v.id, "popup"))
        .occlude()
        .when(wide, |d| d.w(by.size.width))
        .max_w(window.viewport_size().width - px(16.))
        .max_h(tall)
        .overflow_y_scroll()
        .when(hover, |d| d.on_hover(move |on, _, cx| rest(1, *on, cx)))
        .on_mouse_down_out(move |e, _, cx| {
            // A press on what opened it is its own: it shuts it itself.
            let by = shared.box_of(&key).unwrap_or_default();
            if last && shared.menu.borrow().is_none() && !by.contains(&e.position) {
                me.send(&id, Event::Dismiss, cx);
            }
        })
        .child(drawn)
        .into_any_element();
    d.child(floating(by, side, align, &v.id, content, p, window))
}

/// Tells a popup that opens under the pointer that it came (and rested for `opens`), or that it left
/// both it and what opens it.
fn at_rest(v: &View, open: bool, opens: Duration, p: &Pen, window: &mut Window, cx: &mut App) -> impl Fn(usize, bool, &mut App) + Clone + 'static {
    let st = p.at(&v.id).state("rest", window, cx, |_, _| Resting::default());
    let (p, id) = (p.clone(), v.id.clone());
    move |which, on, cx| {
        let (p, id) = (p.clone(), id.clone());
        st.update(cx, |r, cx| {
            if which == 0 { r.on.0 = on } else { r.on.1 = on }
            let wait = if r.on.0 || r.on.1 { opens } else { REST };
            r.wait = Some(cx.spawn(async move |this, cx| {
                cx.background_executor().timer(wait).await;
                this.update(cx, |r, cx| {
                    let over = r.on.0 || r.on.1;
                    if over != open {
                        let e = if over { Event::Open } else { Event::Dismiss };
                        cx.defer(move |cx| p.send(&id, e, cx));
                    }
                })
                .ok();
            }));
        });
    }
}

// ---------------------------------------------------------------- lists: a menu's, a dressed select's

/// A line of a list that floats.
#[derive(Clone, Default)]
struct Line {
    id: String,
    label: String,
    sub: String,
    group: String,
    icon: Option<String>,
    swatch: Option<String>,
    keys: String,
    on: Option<bool>,
    danger: bool,
    off: bool,
    /// It names those after it.
    heading: bool,
    items: Vec<Line>,
}

impl Line {
    fn of(m: &MenuItem) -> Line {
        Line { id: m.id.clone(), label: m.label.clone(), icon: m.icon.as_ref().map(|(_, p)| p.clone()), keys: m.keys.clone(), on: m.on, danger: m.danger, off: m.off, heading: m.heading, items: m.items.iter().map(Line::of).collect(), ..Line::default() }
    }

    /// A line between items is one with nothing to choose.
    fn rule(&self) -> bool {
        self.id.is_empty() && self.items.is_empty() && self.label.is_empty()
    }

    fn takes(&self) -> bool {
        !self.off && !self.heading && !self.rule()
    }
}

struct Listed {
    open: bool,
    /// Where a context menu was asked for.
    at: Option<Point<Pixels>>,
    /// What's lit in each panel the keyboard is in, the last the one it moves in.
    lit: Vec<usize>,
    /// How many panels are out.
    out: usize,
    typed: (String, Instant),
    focus: FocusHandle,
    back: Option<FocusHandle>,
    find: Option<Entity<Input>>,
    /// It was shut by a press on what opens it: that press doesn't open it again.
    shut: Option<Instant>,
}

impl Listed {
    fn new(cx: &mut App) -> Self {
        Listed { open: false, at: None, lit: vec![], out: 1, typed: (String::new(), Instant::now()), focus: cx.focus_handle(), back: None, find: None, shut: None }
    }

    fn show(&mut self, at: Option<Point<Pixels>>, lit: Option<usize>) {
        self.open = true;
        self.at = at;
        self.lit = lit.into_iter().collect();
        self.out = 1;
        self.typed.0.clear();
    }
}

/// One of a row's keys, by its id.
type Act = Rc<dyn Fn(&str, &mut App)>;
type Choose = Rc<dyn Fn(&str, &mut Window, &mut App)>;

fn open(st: &Entity<Listed>, at: Option<Point<Pixels>>, lit: Option<usize>, window: &mut Window, cx: &mut App) {
    let back = window.focused(cx);
    let focus = st.read(cx).focus.clone();
    st.update(cx, |s, cx| {
        s.show(at, lit);
        s.back = back;
        cx.notify();
    });
    window.focus(&focus, cx);
}

fn shut(st: &Entity<Listed>, window: &mut Window, cx: &mut App) {
    let back = st.update(cx, |s, cx| {
        s.open = false;
        cx.notify();
        s.back.take()
    });
    if let Some(f) = back {
        window.focus(&f, cx);
    }
}

/// The lines of the panel `path` leads to.
fn panel_at<'a>(lines: &'a [Line], path: &[usize]) -> &'a [Line] {
    path.iter().fold(lines, |ls, i| ls.get(*i).map_or(&[], |l| &l.items))
}

/// The next line that can be chosen, `by` one way from `at`, round the ends.
fn step(lines: &[Line], at: Option<usize>, by: isize) -> Option<usize> {
    let n = lines.len() as isize;
    let mut i = at.map_or(if by > 0 { -1 } else { n }, |i| i as isize);
    for _ in 0..n {
        i = (i + by).rem_euclid(n);
        if lines[i as usize].takes() {
            return Some(i as usize);
        }
    }
    None
}

/// What a key does in an open list: whether it was the list's.
fn typed(e: &KeyDownEvent, st: &Entity<Listed>, lines: &[Line], stays: bool, choose: &Choose, window: &mut Window, cx: &mut App) -> bool {
    let (path, finds) = {
        let s = st.read(cx);
        (s.lit.clone(), s.find.is_some())
    };
    let (now, up) = path.split_last().map(|(i, up)| (Some(*i), up.to_vec())).unwrap_or((None, vec![]));
    let here = panel_at(lines, &up);
    let light = |to: Option<usize>, cx: &mut App| {
        if let Some(i) = to {
            st.update(cx, |s, cx| {
                s.lit = up.iter().copied().chain([i]).collect();
                s.out = s.lit.len();
                cx.notify();
            });
        }
    };
    let into = |cx: &mut App| {
        let first = now.and_then(|i| here.get(i)).filter(|l| !l.off).and_then(|l| step(&l.items, None, 1));
        if let Some(f) = first {
            st.update(cx, |s, cx| {
                s.lit.push(f);
                s.out = s.lit.len();
                cx.notify();
            });
        }
        first.is_some()
    };
    match e.keystroke.key.as_str() {
        "down" => light(step(here, now, 1), cx),
        "up" => light(step(here, now, -1), cx),
        "home" if !finds => light(step(here, None, 1), cx),
        "end" if !finds => light(step(here, None, -1), cx),
        "right" if !finds => drop(into(cx)),
        "left" if !finds => {
            if path.len() > 1 {
                st.update(cx, |s, cx| {
                    s.lit.pop();
                    s.out = s.lit.len();
                    cx.notify();
                });
            }
        }
        "space" if finds => return false,
        "enter" | "space" => {
            if let Some(l) = now.and_then(|i| here.get(i)).filter(|l| l.takes())
                && !into(cx)
            {
                let id = l.id.clone();
                if !stays {
                    shut(st, window, cx);
                }
                choose(&id, window, cx);
            }
        }
        "escape" => {
            if path.len() > 1 {
                st.update(cx, |s, cx| {
                    s.lit.pop();
                    s.out = s.lit.len();
                    cx.notify();
                });
            } else {
                shut(st, window, cx);
            }
        }
        "tab" => shut(st, window, cx),
        _ => {
            if finds {
                return false;
            }
            let Some(c) = keys::letter(&e.keystroke) else { return false };
            let word = {
                let s = st.read(cx);
                if s.typed.1.elapsed() > Duration::from_millis(500) { c.to_lowercase() } else { format!("{}{}", s.typed.0, c.to_lowercase()) }
            };
            let hit = here.iter().position(|l| l.takes() && l.label.to_lowercase().starts_with(&word));
            st.update(cx, |s, _| s.typed = (word, Instant::now()));
            light(hit, cx);
        }
    }
    true
}

/// One panel of a list, and those out of it.
#[allow(clippy::too_many_arguments)]
fn panel(key: &str, lines: &[Line], up: &[usize], least: Pixels, stays: bool, st: &Entity<Listed>, choose: &Choose, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = Look { zoom: p.look.zoom, ..Look::get(cx) };
    let level = up.len();
    let (lit, out) = {
        let s = st.read(cx);
        (s.lit.get(level).copied().filter(|_| s.lit.starts_with(up)), s.out)
    };
    let here = panel_at(lines, up);
    let checks = here.iter().any(|l| l.on.is_some());
    let mut rows: Vec<AnyElement> = vec![];
    let mut group = "";
    for (i, line) in here.iter().enumerate() {
        if line.group != group {
            group = &line.group;
            if !group.is_empty() {
                rows.push(heading(group, &l).into_any_element());
            }
        }
        if line.rule() {
            rows.push(div().flex_none().my(u(4.)).h(px(l.w2)).bg(l.line2).into_any_element());
            continue;
        }
        if line.heading {
            rows.push(heading(&line.label, &l).into_any_element());
            continue;
        }
        let deep = !line.items.is_empty();
        let ink = if line.danger { l.red } else { l.ink };
        let mut pen = p.clone();
        (pen.ink, pen.lit) = (ink, None);
        let dress = match (&line.swatch, &line.icon) {
            (Some(c), _) => Some(pick::dot(color(c), pick::dark(&rrggbb(c)), 12. * l.zoom, false, false, &l).into_any_element()),
            (_, Some(path)) => Some(draw::icon(path, 14., None, false, &pen)),
            _ => None,
        };
        let row_key = format!("{key}:{level}:{i}");
        let (hover, st2, choose2) = (st.clone(), st.clone(), choose.clone());
        let (path, id, off) = (up.iter().copied().chain([i]).collect::<Vec<_>>(), line.id.clone(), line.off);
        let light = path.clone();
        rows.push(
            div()
                .id(p.id(&row_key, "row"))
                .role(if line.on.is_some() { gpui::Role::MenuItemCheckBox } else { gpui::Role::MenuItem })
                .aria_label(line.label.clone())
                .when_some(line.on, |d, on| d.aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False }))
                .relative()
                .flex()
                .flex_none()
                .min_h(u(24.))
                .py(u(4.))
                .items_center()
                .gap(u(6.))
                .px(u(8.))
                .text_size(u(13.))
                .line_height(u(16.))
                .text_color(ink)
                .when(off, |d| d.opacity(0.4))
                .when(!off, |d| d.cursor_pointer())
                .when(lit == Some(i), |d| d.bg(l.hover))
                .when(deep, |d| d.child(placed(row_key.clone(), p)))
                .when(checks, |d| d.child(ticked(line.on, &l)))
                .children(dress)
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .child(div().truncate().child(line.label.clone()))
                        .when(!line.sub.is_empty(), |d| d.child(div().text_size(u(11.)).line_height(u(14.)).text_color(l.ink3).child(line.sub.clone()))),
                )
                .when(!line.keys.is_empty(), |d| d.child(div().flex_none().pl(u(12.)).text_size(u(12.)).text_color(l.ink3).child(line.keys.clone())))
                .when(deep, |d| d.child(marks::arrow(false, l.z(10.), l.ink3)))
                .on_mouse_move(move |_, _, cx| {
                    let want = light.len() + usize::from(deep && !off);
                    if hover.read(cx).lit != light || hover.read(cx).out != want {
                        hover.update(cx, |s, cx| {
                            s.lit = light.clone();
                            s.out = want;
                            cx.notify();
                        });
                    }
                })
                .on_click(move |_, window, cx| {
                    cx.stop_propagation();
                    if off || deep {
                        return;
                    }
                    if !stays {
                        shut(&st2, window, cx);
                    }
                    choose2(&id, window, cx);
                })
                .into_any_element(),
        );
    }
    // What's out of the lit line, beside it.
    let next = lit.filter(|i| out > level + 1 && here.get(*i).is_some_and(|l| !l.items.is_empty())).map(|i| {
        let path: Vec<usize> = up.iter().copied().chain([i]).collect();
        let by = p.shared.box_of(&format!("{key}:{level}:{i}")).unwrap_or_default();
        let sub = panel(key, lines, &path, px(0.), stays, st, choose, p, window, cx);
        floating(by, Side::Right, Align::Start, &format!("{key}:{level}"), sub, p, window)
    });
    let find = st.read(cx).find.clone().filter(|_| level == 0);
    let empty = rows.is_empty();
    let scroll = p.shared.scroll_of(&format!("{key}:{level}:list"));
    if let Some(i) = lit {
        let was = p.at(key).state(&format!("lit{level}"), window, cx, |_, _| usize::MAX);
        if *was.read(cx) != i {
            was.update(cx, |w, _| *w = i);
            let heads = here[..=i.min(here.len().saturating_sub(1))].iter().map(|l| l.group.as_str()).filter(|g| !g.is_empty()).fold((0, ""), |(n, last), g| if g == last { (n, last) } else { (n + 1, g) }).0;
            scroll.scroll_to_item(i + heads);
        }
    }
    kit::float(&l)
        .id(p.id(key, &format!("panel{level}")))
        .role(gpui::Role::Menu)
        .occlude()
        .min_w(least.max(l.z(140.)))
        .max_w(l.z(360.))
        .flex()
        .flex_col()
        .when_some(find, |d, f| d.child(div().flex().flex_none().h(u(28.)).items_center().px(u(8.)).border_b(px(l.w2)).border_color(l.line2).child(Input::root(&f, cx).text_color(l.ink).aria_label("Find").flex_1().min_w_0().h_full().text_size(u(13.)))))
        .child(
            div()
                .id(p.id(key, &format!("list{level}")))
                .flex()
                .flex_col()
                .py(u(4.))
                .max_h(l.z(360.).min(window.viewport_size().height - px(32.)))
                .overflow_y_scroll()
                .track_scroll(&scroll)
                .children(rows)
                .when(empty, |d| d.child(div().px(u(8.)).h(u(24.)).flex().items_center().text_size(u(12.)).text_color(l.ink3).child("Nothing"))),
        )
        .children(next)
        .into_any_element()
}

/// The whole of an open list, by what opens it or at a point.
#[allow(clippy::too_many_arguments)]
fn list(v: &View, lines: Vec<Line>, by: Bounds<Pixels>, side: (Side, Align), stays: bool, st: &Entity<Listed>, choose: Choose, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    *p.shared.menu.borrow_mut() = Some(v.id.clone());
    let (at, focus) = {
        let s = st.read(cx);
        (s.at, s.focus.clone())
    };
    let by = at.map(|a| Bounds::new(a, size(px(0.), px(0.)))).unwrap_or(by);
    let drawn = panel(&v.id, &lines, &[], if at.is_none() && stays { by.size.width } else { px(0.) }, stays, st, &choose, p, window, cx);
    let (st1, st2, st3) = (st.clone(), st.clone(), st.clone());
    let (shared, key) = (p.shared.clone(), v.id.clone());
    let content = div()
        .id(p.id(&v.id, "list"))
        .track_focus(&focus)
        .key_context("KitFloat")
        .on_action(move |_: &kit::Dismiss, window, cx| {
            if st1.read(cx).lit.len() > 1 {
                st1.update(cx, |s, cx| {
                    s.lit.pop();
                    s.out = s.lit.len();
                    cx.notify();
                });
            } else {
                shut(&st1, window, cx);
            }
        })
        .capture_key_down(move |e, window, cx| {
            if typed(e, &st2, &lines, stays, &choose, window, cx) {
                cx.stop_propagation();
            }
        })
        .on_mouse_down_out(move |e, window, cx| {
            // A panel out of it isn't outside it.
            let inside = shared.boxes.borrow().iter().any(|(k, b)| k.starts_with(&format!("{key}:")) && k.ends_with(":float") && b.contains(&e.position));
            if !inside {
                shut(&st3, window, cx);
                st3.update(cx, |s, _| s.shut = Some(Instant::now()));
            }
        })
        .child(drawn)
        .into_any_element();
    floating(by, side.0, side.1, &v.id, content, p, window)
}

fn menu(d: Stateful<Div>, v: &View, items: &[MenuItem], context: bool, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let st = p.at(&v.id).state("menu", window, cx, |_, cx| Listed::new(cx));
    let key = format!("{}:by", v.id);
    let first = v.kids.first().map(|k| draw::view(k, p, window, cx));
    let shown = st.read(cx).open;
    let lines: Vec<Line> = items.iter().map(Line::of).collect();
    // Its first kid takes the keyboard itself when it's a key; else this does for it.
    let own = v.kids.first().is_some_and(|k| matches!(k.part, Part::Key { .. }) || k.on.press || k.on.focus.is_some());
    let mut d = d.child(div().flex().flex_col().children(first)).child(placed(key.clone(), p));
    if v.said.off {
        return d;
    }
    if !own && !context {
        let l = p.look;
        d = d.track_focus(&p.shared.focus_of(&v.id, cx).tab_index(0).tab_stop(true)).focus_visible(move |s| s.shadow(kit::ring(&l))).cursor_pointer();
    }
    if !p.hushed {
        d = d.aria_expanded(shown);
    }
    let first_line = step(&lines, None, 1);
    let (st1, st2, st3) = (st.clone(), st.clone(), st.clone());
    let d = if context {
        d.on_mouse_down(MouseButton::Right, move |e, window, cx| {
            cx.stop_propagation();
            open(&st1, Some(e.position), None, window, cx);
        })
    } else {
        // Heard before what's in it, which takes its own press.
        let (held, held2) = (p.at(&v.id).state("held", window, cx, |_, _| false), p.at(&v.id).state("held", window, cx, |_, _| false));
        d.capture_any_mouse_down(move |e, _, cx| held.update(cx, |h, _| *h = e.button == MouseButton::Left)).capture_any_mouse_up(move |_, window, cx| {
            let just = st1.read(cx).shut.is_some_and(|t| t.elapsed() < Duration::from_millis(250));
            if held2.update(cx, |h, _| std::mem::take(h)) && !st1.read(cx).open && !just {
                // After its own press, which would take the keyboard back.
                let st1 = st1.clone();
                window.defer(cx, move |window, cx| open(&st1, None, None, window, cx));
            }
        })
    };
    let mut d = d.on_key_down(move |e, window, cx| {
        let k = e.keystroke.key.as_str();
        let opens = if context { k == "f10" && e.keystroke.modifiers.shift || k == "menu" } else { matches!(k, "enter" | "space" | "down") && !e.keystroke.modifiers.modified() };
        if opens && !st2.read(cx).open {
            cx.stop_propagation();
            open(&st2, None, first_line, window, cx);
        }
    });
    if shown {
        let (pen, id) = (p.clone(), v.id.clone());
        let choose: Choose = Rc::new(move |what, _, cx| pen.send(&id, Event::Choose { id: what.into() }, cx));
        let by = p.shared.box_of(&key).unwrap_or_default();
        d = d.child(list(v, lines, by, (Side::Bottom, Align::Start), false, &st3, choose, p, window, cx));
    }
    d
}

/// A Select whose choices are more than words, or several at once.
pub struct Choice<'a> {
    pub options: &'a [Opt],
    pub value: &'a [String],
    pub placeholder: &'a str,
    pub many: bool,
    pub find: bool,
}

pub fn choices(v: &View, c: Choice, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let st = p.at(&v.id).state("choices", window, cx, |_, cx| Listed::new(cx));
    if c.find && st.read(cx).find.is_none() {
        let made = kit::field(p.id(&v.id, "find"), "", "Find…", window, cx);
        cx.observe(&made, {
            let st = st.downgrade();
            move |_, cx| {
                st.update(cx, |s, cx| {
                    s.lit = vec![0];
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
        st.update(cx, |s, _| s.find = Some(made));
    }
    let shown = st.read(cx).open;
    let words = st.read(cx).find.clone().map(|f| kit::fold(f.read(cx).get_value())).unwrap_or_default();
    let line = |o: &Opt| Line { id: o.value.clone(), label: o.label.clone(), sub: o.sub.clone(), group: o.group.clone(), icon: o.icon.as_ref().map(|(_, p)| p.clone()), swatch: o.swatch.clone(), on: Some(c.value.contains(&o.value)), off: o.off, ..Line::default() };
    // As the kit's list has them: those in no group, then each group's.
    let mut groups: Vec<&str> = vec![""];
    for o in c.options {
        if !groups.contains(&o.group.as_str()) {
            groups.push(&o.group);
        }
    }
    let lines: Vec<Line> = groups.iter().flat_map(|g| c.options.iter().filter(move |o| o.group == *g)).filter(|o| words.is_empty() || kit::fold(&o.label).contains(&words)).map(line).collect();
    let picked: Vec<&Opt> = c.options.iter().filter(|o| c.value.contains(&o.value)).collect();
    let dress = picked.first().filter(|_| picked.len() == 1).and_then(|o| match (&o.swatch, &o.icon) {
        (Some(c), _) => Some(pick::dot(color(c), pick::dark(&rrggbb(c)), 12. * l.zoom, false, false, &l).into_any_element()),
        (_, Some((_, path))) => Some(draw::icon(path, 14., None, false, p)),
        _ => None,
    });
    let said = if picked.is_empty() { c.placeholder.to_string() } else { picked.iter().map(|o| o.label.as_str()).collect::<Vec<_>>().join(", ") };
    let focus = p.shared.focus_of(&v.id, cx);
    let key = format!("{}:by", v.id);
    let at = lines.iter().position(|l| l.on == Some(true)).or_else(|| step(&lines, None, 1));
    let (st1, st2, off) = (st.clone(), st.clone(), v.said.off);
    let begin = Rc::new(move |st: &Entity<Listed>, window: &mut Window, cx: &mut App| {
        open(st, None, at, window, cx);
        if let Some(f) = st.read(cx).find.clone() {
            f.update(cx, |f, cx| {
                f.clear(Default::default(), window, cx);
                f.focus(window, cx);
            });
        }
    });
    let begin2 = begin.clone();
    let mut d = div().relative().min_w_0().flex().child(
        div()
            .id(p.id(&v.id, "trigger"))
            .role(gpui::Role::ComboBox)
            .aria_label(v.said.label.clone())
            .aria_value(said.clone())
            .aria_expanded(shown)
            .relative()
            .flex()
            .h(u(22.))
            .max_w_full()
            .min_w_0()
            .items_center()
            .gap(u(6.))
            .rounded(u(4.))
            .px(u(6.))
            .text_size(u(13.))
            .line_height(u(16.))
            .text_color(if picked.is_empty() { l.ink3 } else { l.ink })
            .when(shown, |d| d.bg(l.hover))
            .when(!off, |d| {
                d.track_focus(&focus.tab_index(0).tab_stop(true))
                    .focus_visible(move |s| s.shadow(kit::ring(&l)))
                    .hover(kit::lit(&l))
                    .on_click(move |e, window, cx| {
                        cx.stop_propagation();
                        let just = st1.read(cx).shut.is_some_and(|t| t.elapsed() < Duration::from_millis(250));
                        if !st1.read(cx).open && (!just || e.is_keyboard()) {
                            begin(&st1, window, cx);
                        }
                    })
                    .on_key_down(move |e, window, cx| {
                        if matches!(e.keystroke.key.as_str(), "down" | "up") && !st2.read(cx).open {
                            cx.stop_propagation();
                            begin2(&st2, window, cx);
                        }
                    })
            })
            .children(dress)
            .child(div().min_w_0().truncate().child(said))
            .child(kit::updown(&l))
            .child(placed(key.clone(), p)),
    );
    if shown {
        let (pen, id, many, now) = (p.clone(), v.id.clone(), c.many, c.value.to_vec());
        let order: Vec<String> = c.options.iter().map(|o| o.value.clone()).collect();
        let choose: Choose = Rc::new(move |what, _, cx| {
            let value = if many {
                // In the options' order, whichever was chosen first.
                json!(order.iter().filter(|o| now.contains(*o) != (o.as_str() == what)).collect::<Vec<_>>())
            } else {
                json!(what)
            };
            pen.send(&id, Event::Change { value }, cx);
        });
        let by = p.shared.box_of(&key).unwrap_or_default();
        d = d.child(list(v, lines, by, (Side::Bottom, Align::Start), c.many, &st, choose, p, window, cx));
    }
    d.into_any_element()
}

// ---------------------------------------------------------------- dialogs, sheets, toasts

/// A modal's focus: what had it before, and its own.
struct Sheet {
    open: bool,
    back: Option<FocusHandle>,
    focus: FocusHandle,
}

#[allow(clippy::too_many_arguments)]
fn modal(v: &View, on: bool, kind: ModalKind, title: &str, detail: &str, free: bool, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let base = div().id(p.id(&v.id, "box")).absolute().size_0();
    let st = p.at(&v.id).state("sheet", window, cx, |_, cx| Sheet { open: false, back: None, focus: cx.focus_handle() });
    let focus = st.read(cx).focus.clone();
    let was = st.read(cx).open;
    if on && !was {
        let back = window.focused(cx);
        st.update(cx, |s, _| (s.open, s.back) = (true, back));
        // The keyboard goes to its first control once it's drawn, unless the widget sent it somewhere.
        let stops: Vec<String> = keys::stops(v).into_iter().map(str::to_string).collect();
        let (shared, focus) = (p.shared.clone(), focus.clone());
        window.on_next_frame(move |window, cx| {
            if focus.contains_focused(window, cx) {
                return;
            }
            let first = stops.iter().find_map(|id| shared.focus.borrow().get(id).cloned());
            window.focus(&first.unwrap_or(focus), cx);
        });
    } else if !on && was {
        let back = st.update(cx, |s, _| {
            s.open = false;
            s.back.take()
        });
        if let Some(f) = back.filter(|_| focus.contains_focused(window, cx) || window.focused(cx).is_none()) {
            window.focus(&f, cx);
        }
    }
    if !on {
        return base;
    }
    let view = window.viewport_size();
    let mut pen = p.clone();
    (pen.dir, pen.ink) = (Dir::Down, l.ink);
    let kids = draw::kids(&v.kids, &pen, window, cx);
    let edge = px(16.);
    let wide = |w: f32| match v.style.w {
        Some(Len::Pt(w)) => l.z(w),
        Some(Len::Of { of }) => view.width * of,
        None => match v.style.max_w {
            Some(Len::Pt(w)) => l.z(w),
            _ => l.z(w),
        },
    };
    let sheet = kit::float(&l)
        .id(p.id(&v.id, "sheet"))
        .role(if kind == ModalKind::Alert { gpui::Role::AlertDialog } else { gpui::Role::Dialog })
        .aria_label(if title.is_empty() { v.said.label.clone() } else { title.to_string() })
        .track_focus(&focus.tab_stop(false))
        .absolute()
        .occlude()
        .flex()
        .flex_col();
    let sheet = match kind {
        ModalKind::Dialog | ModalKind::Alert => {
            let w = wide(if kind == ModalKind::Alert { 340. } else { 440. }).min(view.width - edge * 2.);
            let top = l.z(72.).min(view.height * 0.12);
            sheet.top(top).left((view.width - w) / 2.).w(w).max_h(view.height - top - edge)
        }
        ModalKind::Left | ModalKind::Right => {
            let w = wide(340.).min(view.width - edge);
            let s = sheet.top_0().h(view.height).w(w).rounded(px(0.));
            if kind == ModalKind::Left { s.left_0() } else { s.right_0() }
        }
        ModalKind::Top | ModalKind::Bottom => {
            let w = wide(640.).min(view.width);
            let s = sheet.left((view.width - w) / 2.).w(w).max_h(view.height - edge * 4.);
            if kind == ModalKind::Top { s.top_0().rounded_t(px(0.)) } else { s.bottom_0().rounded_b(px(0.)) }
        }
    };
    let head = (!title.is_empty() || !detail.is_empty()).then(|| {
        div()
            .flex()
            .flex_col()
            .flex_none()
            .gap(u(2.))
            .px(u(12.))
            .pt(u(12.))
            .pb(u(8.))
            .when(!title.is_empty(), |d| d.child(div().text_size(u(14.)).line_height(u(20.)).font_weight(FontWeight::SEMIBOLD).child(title.to_string())))
            .when(!detail.is_empty(), |d| d.child(div().text_size(u(12.)).line_height(u(16.)).text_color(l.ink2).child(detail.to_string())))
    });
    let (pen, id) = (p.clone(), v.id.clone());
    let sheet = sheet
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .children(head)
        .child(div().id(p.id(&v.id, "sheet-room")).flex().flex_col().min_h_0().overflow_y_scroll().children(kids));
    let room = div().id(p.id(&v.id, "scrim")).relative().w(view.width).h(view.height);
    let scrim = if free {
        // The window behind is as it was, and answers: only the sheet is in its way.
        room.child(sheet.child(crate::webview::covering()).on_scroll(|_, _, cx| cx.stop_propagation()))
    } else {
        room.occlude()
            .bg(gpui::black().opacity(if l.dark { 0.5 } else { 0.24 }))
            .child(crate::webview::covering())
            .on_scroll(|_, _, cx| cx.stop_propagation())
            .when(kind != ModalKind::Alert, |d| d.on_mouse_down(MouseButton::Left, move |_, _, cx| pen.send(&id, Event::Dismiss, cx)))
            .child(sheet)
    };
    base.child(deferred(anchored().position(point(px(0.), px(0.))).child(scrim)).with_priority(2))
}

/// A toast's time: it stops while the pointer is on it.
#[derive(Default)]
struct Timed {
    open: bool,
    over: bool,
    wait: Option<Task<()>>,
}

fn toast(v: &View, on: bool, ms: u32, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let base = div().id(p.id(&v.id, "box")).absolute().size_0();
    let st = p.at(&v.id).state("toast", window, cx, |_, _| Timed::default());
    let run = {
        let (p, id) = (p.clone(), v.id.clone());
        move |st: &Entity<Timed>, cx: &mut App| {
            let (p, id) = (p.clone(), id.clone());
            st.update(cx, |t, cx| {
                t.wait = (ms > 0 && !t.over).then(|| {
                    cx.spawn(async move |_, cx| {
                        cx.background_executor().timer(Duration::from_millis(u64::from(ms))).await;
                        cx.update(|cx| p.send(&id, Event::Dismiss, cx));
                    })
                });
            });
        }
    };
    if st.read(cx).open != on {
        st.update(cx, |t, _| *t = Timed { open: on, over: false, wait: None });
        if on {
            run(&st, cx);
            let words = keys::words(v);
            window.defer(cx, move |window, cx| {
                use ui_sdk::foundation::platform::{AnnouncePriority, announce_with};
                announce_with(&words, AnnouncePriority::Polite, window, cx);
            });
        }
    }
    if !on {
        return base;
    }
    let mut pen = p.clone();
    (pen.dir, pen.ink) = (Dir::Down, l.ink);
    let kids = draw::kids(&v.kids, &pen, window, cx);
    let view = window.viewport_size();
    let drawn = kit::float(&l)
        .id(p.id(&v.id, "toast"))
        .role(gpui::Role::Status)
        .aria_label(keys::words(v))
        .occlude()
        .max_w((view.width - px(32.)).min(l.z(480.)))
        .px(u(12.))
        .py(u(8.))
        .flex()
        .flex_col()
        .on_hover(move |over, _, cx| {
            let over = *over;
            st.update(cx, |t, _| t.over = over);
            run(&st, cx);
        })
        .children(kids);
    base.child(deferred(anchored().anchor(Anchor::BottomCenter).position(point(view.width / 2., view.height - px(16.))).child(drawn)).with_priority(3))
}

// ---------------------------------------------------------------- what slides

/// How far a row is slid aside, and when it last was.
#[derive(Default)]
struct Slid {
    x: f32,
    wait: Option<Task<()>>,
}

/// Where a slid row rests, let go at `x`: shut, on its keys (`end` and `start` wide), or, past most of
/// its width, doing the first of them.
#[derive(Debug, PartialEq)]
pub enum Rests {
    At(f32),
    Full(bool),
}

pub fn rests(x: f32, end: f32, start: f32, width: f32) -> Rests {
    let keys = if x < 0. { end } else { start };
    if keys == 0. || x.abs() < keys / 2. {
        Rests::At(0.)
    } else if x.abs() > (width * 0.6).max(keys + 24.) {
        Rests::Full(x < 0.)
    } else {
        Rests::At(keys.copysign(x))
    }
}

fn swipe(d: Stateful<Div>, v: &View, end: &[MenuItem], start: &[MenuItem], p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let st = p.at(&v.id).state("slid", window, cx, |_, _| Slid::default());
    let menu = p.at(&v.id).state("menu", window, cx, |_, cx| Listed::new(cx));
    let x = st.read(cx).x;
    let first = v.kids.first().map(|k| draw::view(k, p, window, cx));
    const KEY: f32 = 72.;
    let each = KEY * l.zoom;
    let act: Act = {
        let (p, id, st) = (p.clone(), v.id.clone(), st.clone());
        Rc::new(move |what, cx| {
            st.update(cx, |s, cx| {
                s.x = 0.;
                cx.notify();
            });
            p.send(&id, Event::Choose { id: what.into() }, cx);
        })
    };
    let keys = |items: &[MenuItem], x: f32| -> Vec<AnyElement> {
        let share = (x.abs() / items.len().max(1) as f32).max(each);
        items
            .iter()
            .map(|m| {
                let (act, id) = (act.clone(), m.id.clone());
                let mut pen = p.clone();
                pen.ink = if m.danger { l.white } else { l.ink };
                kit::focusable(div().id(p.id(&v.id, &format!("swipe:{}", m.id))), &l)
                    .aria_label(m.label.clone())
                    .flex()
                    .flex_none()
                    .w(px(share))
                    .h_full()
                    .items_center()
                    .justify_center()
                    .gap(u(6.))
                    .text_size(u(12.))
                    .line_height(u(16.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(pen.ink)
                    .map(|d| if m.danger { d.bg(l.red) } else { d.bg(l.hover) })
                    .cursor_pointer()
                    .children(m.icon.as_ref().map(|(_, path)| draw::icon(path, 14., None, false, &pen)))
                    .child(m.label.clone())
                    .on_click(move |_, _, cx| {
                        cx.stop_propagation();
                        act(&id, cx);
                    })
                    .into_any_element()
            })
            .collect()
    };
    let (ends, starts) = (end.len() as f32 * each, start.len() as f32 * each);
    let under = if x < 0. {
        Some(div().absolute().top_0().right_0().h_full().w(px(-x)).overflow_hidden().flex().children(keys(end, x)))
    } else if x > 0. {
        Some(div().absolute().top_0().left_0().h_full().w(px(x)).overflow_hidden().flex().children(keys(start, x)))
    } else {
        None
    };
    let settle: Rc<dyn Fn(&mut App)> = {
        let (st, act, shared, id) = (st.clone(), act.clone(), p.shared.clone(), v.id.clone());
        let (last, first) = (end.first().map(|m| m.id.clone()), start.first().map(|m| m.id.clone()));
        Rc::new(move |cx| {
            let width = shared.box_of(&format!("{id}:row")).map_or(400., |b| f32::from(b.size.width));
            match rests(st.read(cx).x, ends, starts, width) {
                Rests::At(x) => st.update(cx, |s, cx| {
                    s.x = x;
                    cx.notify();
                }),
                Rests::Full(end) => {
                    if let Some(m) = if end { &last } else { &first } {
                        act(m, cx);
                    }
                }
            }
        })
    };
    let slide = st.clone();
    let (m1, m2) = (menu.clone(), menu.clone());
    let mut d = d
        .overflow_hidden()
        .child(placed(format!("{}:row", v.id), p))
        .children(under)
        .child(div().relative().left(px(x)).flex().flex_col().children(first))
        .on_scroll(move |e, window, cx| {
            let by = e.delta.pixel_delta(window.line_height());
            let (dx, dy) = (f32::from(by.x), f32::from(by.y));
            let over = matches!(e.touch_phase, TouchPhase::Ended | TouchPhase::Cancelled);
            if !over && dx.abs() <= dy.abs() {
                return;
            }
            let was = slide.read(cx).x;
            if over {
                if was != 0. {
                    settle(cx);
                }
                return;
            }
            cx.stop_propagation();
            let (least, most) = (if ends > 0. { f32::MIN } else { 0. }, if starts > 0. { f32::MAX } else { 0. });
            let settle = settle.clone();
            slide.update(cx, |s, cx| {
                s.x = (s.x + dx).clamp(least, most);
                // A wheel says nothing as it stops: it rests a moment after its last turn.
                s.wait = Some(cx.spawn(async move |_, cx| {
                    cx.background_executor().timer(Duration::from_millis(220)).await;
                    cx.update(|cx| settle(cx));
                }));
                cx.notify();
            });
        })
        // With a mouse alone, what it does is on the right button, as a list's is.
        .on_mouse_down(MouseButton::Right, move |e, window, cx| {
            cx.stop_propagation();
            open(&m1, Some(e.position), None, window, cx);
        });
    if m2.read(cx).open {
        let lines: Vec<Line> = start.iter().chain(end).map(Line::of).collect();
        let choose: Choose = Rc::new(move |what, _, cx| act(what, cx));
        d = d.child(list(v, lines, Bounds::default(), (Side::Bottom, Align::Start), false, &m2, choose, p, window, cx));
    }
    d
}

/// What turns a pager's pages: a swipe or the wheel its way, a page a swipe, and the arrows.
fn turning(d: Stateful<Div>, v: &View, (now, pages): (usize, usize), down: bool, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    // How far a swipe has gone, and whether it has turned the page already.
    let gone = p.at(&v.id).state("gone", window, cx, |_, _| (0f32, false, Instant::now()));
    let go = {
        let (p, id) = (p.clone(), v.id.clone());
        move |by: isize, cx: &mut App| {
            let to = now.saturating_add_signed(by).min(pages - 1);
            if to != now {
                p.send(&id, Event::Change { value: json!(to) }, cx);
            }
        }
    };
    let turn = go.clone();
    let focus = p.shared.focus_of(&v.id, cx);
    d.overflow_hidden()
        .when(pages > 1, |d| {
            d.track_focus(&focus.tab_index(0).tab_stop(true)).focus_visible(move |s| s.shadow(kit::ring(&l))).on_key_down(move |e, _, cx| {
                let by = match e.keystroke.key.as_str() {
                    "pagedown" => 1,
                    "pageup" => -1,
                    "right" if !down => 1,
                    "left" if !down => -1,
                    "down" if down => 1,
                    "up" if down => -1,
                    _ => return,
                };
                cx.stop_propagation();
                go(by, cx);
            })
        })
        .on_scroll(move |e, window, cx| {
            let by = e.delta.pixel_delta(window.line_height());
            let (along, aside) = if down { (f32::from(by.y), f32::from(by.x)) } else { (f32::from(by.x), f32::from(by.y)) };
            if along.abs() <= aside.abs() {
                return;
            }
            cx.stop_propagation();
            let (mut all, mut turned, last) = *gone.read(cx);
            if last.elapsed() > Duration::from_millis(160) || e.touch_phase == TouchPhase::Started {
                (all, turned) = (0., false);
            }
            all += along;
            let turns = !turned && all.abs() > 36.;
            gone.update(cx, |g, _| *g = (all, turned || turns, Instant::now()));
            if turns {
                turn(if all < 0. { 1 } else { -1 }, cx);
            }
        })
}

fn pager(d: Stateful<Div>, v: &View, index: usize, per: u32, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let pages = v.kids.len().div_ceil(per as usize).max(1);
    let now = index.min(pages - 1);
    let mut pen = p.clone();
    pen.dir = Dir::Down;
    pen.width = p.width.map(|w| w / per as f32);
    // Those out of sight are there for their height, and to a screen reader not at all.
    let kids: Vec<AnyElement> = v
        .kids
        .iter()
        .enumerate()
        .map(|(i, k)| {
            let mut pen = pen.clone();
            pen.hushed |= i / per as usize != now;
            div().flex_none().w(relative(1. / per as f32)).flex().flex_col().child(draw::view(k, &pen, window, cx)).into_any_element()
        })
        .collect();
    turning(d, v, (now, pages), false, p, window, cx).child(div().relative().w_full().left(relative(-(now as f32))).flex().items_start().children(kids))
}

/// Pages one under another. They're laid side by side, so each is as tall as the tallest (or as the
/// pager, given a height), and set under one another by the height that came to.
fn stacked(d: Stateful<Div>, v: &View, index: usize, per: u32, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let per = per as usize;
    let pages = v.kids.len().div_ceil(per).max(1);
    let now = index.min(pages - 1);
    let key = format!("{}:tall", v.id);
    let tall = p.shared.box_of(&key).map(|b| b.size.height).unwrap_or_default();
    let mut pen = p.clone();
    pen.dir = Dir::Down;
    let kids: Vec<AnyElement> = v
        .kids
        .chunks(per)
        .enumerate()
        .map(|(i, page)| {
            let mut pen = pen.clone();
            pen.hushed |= i != now;
            let page: Vec<AnyElement> = page.iter().map(|k| div().flex_1().flex().flex_col().child(draw::view(k, &pen, window, cx)).into_any_element()).collect();
            // Until its height is known, the others stay out of sight.
            let away = i != now && tall <= px(0.);
            div().relative().flex_none().w_full().left(relative(-(i as f32))).top(tall * (i as f32 - now as f32)).when(away, |d| d.opacity(0.)).flex().flex_col().children(page).into_any_element()
        })
        .collect();
    let (shared, me) = (p.shared.clone(), p.me.clone());
    let measured = canvas(
        move |b, window, _| {
            if shared.boxes.borrow_mut().insert(key, b).is_none_or(|was| was.size.height != b.size.height) {
                window.on_next_frame(move |_, cx| drop(me.update(cx, |_, cx| cx.notify())));
            }
        },
        |_, _, _, _| {},
    );
    turning(d, v, (now, pages), true, p, window, cx).child(div().relative().w_full().when(v.style.h.is_some(), |d| d.h_full()).flex().children(kids).child(measured.absolute().top_0().left_0().size_full()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(id: &str) -> Line {
        Line { id: id.into(), label: id.into(), ..Line::default() }
    }

    #[test]
    fn the_keys_step_over_what_cant_be_chosen_and_round_the_ends() {
        let all = [Line { off: true, ..line("a") }, line("b"), Line::default(), line("c")];
        assert_eq!(step(&all, None, 1), Some(1));
        assert_eq!(step(&all, Some(1), 1), Some(3));
        assert_eq!(step(&all, Some(3), 1), Some(1));
        assert_eq!(step(&all, None, -1), Some(3));
        assert_eq!(step(&[Line::default()], None, 1), None);
        let named = [Line { heading: true, ..line("Sort by") }, line("a")];
        assert_eq!((step(&named, None, 1), step(&named, Some(1), -1)), (Some(1), Some(1)));
    }

    #[test]
    fn what_floats_goes_where_theres_room() {
        let view = size(px(400.), px(300.));
        let by = |y: f32| Bounds::new(point(px(10.), px(y)), size(px(80.), px(22.)));
        assert_eq!(side_of(Side::Bottom, by(20.), size(px(100.), px(200.)), view), Side::Bottom);
        assert_eq!(side_of(Side::Bottom, by(260.), size(px(100.), px(200.)), view), Side::Top);
        assert_eq!(side_of(Side::Bottom, by(20.), size(px(100.), px(900.)), view), Side::Bottom);
    }

    #[test]
    fn a_slid_row_rests_shut_on_its_keys_or_does_the_first() {
        assert_eq!(rests(-20., 144., 0., 400.), Rests::At(0.));
        assert_eq!(rests(-100., 144., 0., 400.), Rests::At(-144.));
        assert_eq!(rests(-300., 144., 0., 400.), Rests::Full(true));
        assert_eq!(rests(60., 144., 72., 400.), Rests::At(72.));
        assert_eq!(rests(60., 144., 0., 400.), Rests::At(0.));
    }
}
