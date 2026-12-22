//! Pictures of widgets from files, with no core: `$SWITCH_GPUI_PAIRS`, a folder of `<name>.old.json`
//! (a widget's messages as they are today) and `<name>.new.json` (the same widget's in Jot), each drawn
//! at every `$SWITCH_GPUI_WIDTHS` ("260,400,700"), light and dark, into `$SWITCH_GPUI_SHOT` as
//! `<name>.<old|new>.<width>.<light|dark>.png`, cut to what the widget takes. `$SWITCH_GPUI_ONLY` is
//! the names to draw (their beginnings, comma between), `$SWITCH_GPUI_SIDES` `old`, `new` or both,
//! `$SWITCH_GPUI_TEXT` how much larger the text is ("1.3"), `$SWITCH_GPUI_REM` how much the window is when it wasn't
//! given that ("1", the app's own after a launch), and `$SWITCH_GPUI_SPOT` where it's as if it
//! were shown (`chat`, `column`, `window`, `tile`).
//!
//! A Jot one's view goes beside its pictures, as `<name>.<width>.json`.
//!
//! `$SWITCH_GPUI_SAMPLES` draws the contract's own samples the same way: `sample.<group>` each, and
//! `opened.<view>` with one thing that opens open. `$SWITCH_GPUI_DRIVE_JOT` is a file of steps, a line
//! each, done to the first of them instead (`drive`, below), what its views were told printed; with
//! `$SWITCH_GPUI_BESIDE`, a second copy of it is under it, its views `beside:ID`; `inside:ID` is one in a widget it holds. Its tools' answers
//! come from `$SWITCH_CORE`, which may be made up.

use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, Bounds, Context, IntoElement, Modifiers, MouseButton, PlatformInput, Pixels, Point, ParentElement, Render, Styled, Window, WindowBounds, WindowOptions, canvas, div, prelude::FluentBuilder, px, size,
};
use serde_json::{Value, json};
use switch_view::env::Spot;
use switch_view::view::View;

use super::holder::{Held, Holder};
use crate::widgets::host::{Host, Source};
use crate::widgets::render::{self, Ctx};
use switch_ui::look::{Look, SANS};

/// One picture's widget.
#[derive(Clone)]
struct Case {
    name: String,
    side: &'static str,
    of: Of,
}

#[derive(Clone)]
enum Of {
    File(PathBuf),
    /// A view as it is, and whether the whole window is its picture (something floats in it).
    View(Rc<View>, bool),
}

struct Board {
    case: Option<Case>,
    width: f32,
    /// What it took, as last laid out.
    high: Rc<Cell<f32>>,
    held: Held,
    beside: Held,
}


impl Render for Board {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::webview::start_frame(window, cx);
        let rem = std::env::var("SWITCH_GPUI_REM").ok().and_then(|t| t.parse().ok()).unwrap_or(text_size());
        window.set_rem_size(px(16. * rem));
        let l = Look::get(cx);
        let drawn = self.case.clone().map(|c| draw(&c, &mut self.held, l, window, cx));
        let beside = self.case.clone().filter(|_| std::env::var_os("SWITCH_GPUI_BESIDE").is_some()).map(|c| draw(&Case { side: "beside", ..c }, &mut self.beside, l, window, cx));
        let high = self.high.clone();
        div().size_full().bg(l.bg).text_color(l.ink).font_family(SANS).font_features(switch_ui::look::tabular()).flex().flex_col().items_start().when_some(drawn, |d, drawn| {
            d.child(
                div().relative().flex_none().w(px(self.width)).child(drawn).child(canvas(move |b, _, _| high.set(f32::from(b.size.height)), |_, _, _, _| {}).absolute().top_0().left_0().size_full()),
            )
        })
        .children(beside.map(|b| div().flex_none().w(px(self.width)).child(b)))
    }
}

fn text_size() -> f32 {
    std::env::var("SWITCH_GPUI_TEXT").ok().and_then(|t| t.parse().ok()).unwrap_or(1.)
}

/// A look at the text size asked for, as the app's is.
fn sized(l: Look) -> Look {
    Look { zoom: l.zoom * text_size(), ..l }
}

fn spot() -> Spot {
    match std::env::var("SWITCH_GPUI_SPOT").as_deref() {
        Ok("column") => Spot::Column,
        Ok("window") => Spot::Window,
        Ok("tile") => Spot::Tile,
        _ => Spot::Chat,
    }
}

fn draw(c: &Case, slot: &mut Held, l: Look, window: &mut Window, cx: &mut App) -> AnyElement {
    // Under its app's name, as the core's are.
    let key = format!("{}#{}", c.name.replacen("__", "/", 1), c.side);
    let host = Host::entity(cx);
    let (app, name) = c.name.split_once("__").unwrap_or(("brain", &c.name));
    let source = Source { app: app.into(), name: name.into(), input: Some(json!({})), placement: None };
    match &c.of {
        Of::View(v, _) => {
            if slot.as_ref().is_none_or(|(k, _)| *k != key) {
                let held = cx.new(|cx| Holder::new(&key, source, spot(), 0, cx));
                held.update(cx, |h, _| h.fixed = Some(v.clone()));
                *slot = Some((key, held));
            }
        }
        Of::File(file) => {
            if !host.read(cx).has(&key) {
                let messages = std::fs::read(file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_array().cloned()).unwrap_or_default();
                host.update(cx, |h, _| if super::is(&messages) { h.hold_jot(&key, messages, source) } else { drop(h.hold(&key, &messages)) });
            }
            if Host::held(slot, &key, spot(), 0, cx).is_none() {
                let Some(surface) = host.read(cx).surface(&key) else { return div().into_any_element() };
                return render::surface(&Ctx::new(&key, surface, l), window, cx);
            }
        }
    }
    if let Some((_, h)) = slot
        && std::env::var_os("SWITCH_GPUI_DRIVE_JOT").is_some()
    {
        let shared = &h.read(cx).shared;
        *shared.seek.borrow_mut() = Some("*".into());
        for (_, h) in shared.nested.borrow().values().flatten() {
            *h.read(cx).shared.seek.borrow_mut() = Some("*".into());
        }
    }
    slot.as_ref().map(|(_, h)| h.clone().into_any_element()).unwrap_or_else(|| div().into_any_element())
}

/// The samples, a group each, and each thing that opens, open.
fn samples() -> Vec<Case> {
    use switch_view::view::Part;
    let case = |name: String, v: View, whole: bool| Case { name, side: "new", of: Of::View(Rc::new(v), whole) };
    let mut out: Vec<Case> = switch_view::sample::groups().into_iter().map(|(n, kids)| case(format!("sample.{}", n.to_lowercase()), View::down("sample", 0., kids), false)).collect();
    out.push(case("sample.acts".into(), acts(), false));
    out.push(case("sample.more".into(), more(), false));
    out.push(case("sample.last".into(), last(), false));
    // A sheet the window behind still answers beside.
    let mut free = View::new("free", Part::Modal { open: true, kind: switch_view::view::ModalKind::Right, title: "Beside it".into(), detail: "What's behind still answers".into(), snap: vec![], free: true });
    free.style.w = Some(switch_view::view::Len::Pt(180.));
    free.kids = vec![View::down("free.in", 0., vec![pressed("free.key", "Done")]).inset(12.)];
    out.push(case("opened.modal.free".into(), View::down("sample", 0., vec![View::across("behind", 0., vec![pressed("behind.key", "Behind")]).inset(12.), free]), true));
    super::keys::each(&switch_view::sample::opened(), &mut |v| {
        if matches!(v.part, Part::Popup { .. } | Part::Modal { .. } | Part::Toast { .. }) {
            out.push(case(format!("opened.{}", v.id), View::down("sample", 0., vec![View::words("above", "Something under it", 13., 16.).inset(8.), v.clone()]), true));
        }
    });
    let modal = |kind, name: &str| {
        let mut v = View::new(format!("modal.{name}"), Part::Modal { open: true, kind, title: "Delete the lease?".into(), detail: "It can't be brought back".into(), snap: vec![], free: false });
        v.kids = vec![View::across("keys", 8., vec![pressed("keep", "Keep"), pressed("delete", "Delete")]).inset(8.)];
        View::down("sample", 0., vec![View::words("above", "Something under it", 13., 16.).inset(8.), v])
    };
    use switch_view::view::ModalKind::*;
    out.extend([(Alert, "alert"), (Left, "left"), (Right, "right"), (Top, "top"), (Bottom, "bottom")].map(|(k, n)| case(format!("opened.modal.{n}"), modal(k, n), true)));
    out
}

fn pressed(id: &str, words: &str) -> View {
    use switch_view::view::{KeyLook, Part};
    let mut v = View::new(id, Part::Key { look: KeyLook::Key, size: Default::default(), latched: false, busy: false });
    v.kids = vec![View::words(format!("{id}.t"), words, 13., 16.)];
    v.on.press = true;
    v
}

/// One view for everything a view can answer to, to drive.
fn acts() -> View {
    use switch_view::view::*;
    let words = |id: &str, t: &str| View::words(id, t, 13., 16.);
    let cell = |id: &str, f: &dyn Fn(&mut On)| {
        let mut v = View::down(id, 0., vec![words(&format!("{id}.t"), id)]).inset(8.).edge(2, Weight::Hair);
        f(&mut v.on);
        v
    };
    let list = |id: &str, axis: Axis, items: &[&str]| {
        let kids = items
            .iter()
            .map(|i| {
                let mut v = View::down(format!("{id}.{i}"), 0., vec![words(&format!("{id}.{i}.t"), i)]).inset(6.);
                v.on.item = i.to_string();
                v
            })
            .collect();
        let mut v = if axis == Axis::Down { View::down(id, 0., kids) } else { View::across(id, 0., kids) };
        v.on.sort = Some(Sort { axis, group: "all".into(), nest: false });
        v.edge(2, Weight::Hair)
    };
    let mut lasso = View::across("lasso", 8., (1..=4).map(|i| {
        let mut v = words(&format!("lasso.{i}"), &format!("Item {i}"));
        v.on.item = i.to_string();
        v
    }).collect()).inset(12.).edge(2, Weight::Hair);
    lasso.on.lasso = true;
    View::down(
        "acts",
        0.,
        vec![
            cell("press", &|o| o.press = true),
            cell("double", &|o| o.double = true),
            cell("hover", &|o| o.hover = true),
            cell("hold", &|o| o.hold = Some(600)),
            cell("drag", &|o| o.drag = Some(Axis::Both)),
            cell("zoom", &|o| o.zoom = true),
            cell("keys", &|o| (o.keys, o.focus) = (vec!["mod+k".into(), "ArrowDown".into()], Some(Focus::Tab))),
            cell("letters", &|o| (o.letters, o.focus) = (true, Some(Focus::Tab))),
            cell("shortcut", &|o| (o.press, o.shortcut) = (true, "mod+shift+y".into())),
            cell("size", &|o| o.size = true),
            list("one", Axis::Down, &["a", "b", "c"]),
            list("two", Axis::Down, &["d", "e"]),
            list("three", Axis::Across, &["f", "g", "h"]),
            lasso,
        ],
    )
}

/// What a hand does that's longer than a press, and what's in a page of its own.
fn more() -> View {
    use switch_view::view::*;
    let cell = |id: &str, f: &dyn Fn(&mut On)| {
        let mut v = View::down(id, 0., vec![View::words(format!("{id}.t"), id, 13., 16.)]).inset(8.).edge(2, Weight::Hair);
        f(&mut v.on);
        v
    };
    let items = (1..=20)
        .map(|i| {
            let mut v = View::down(format!("long.{i}"), 0., vec![View::words(format!("long.{i}.t"), format!("Line {i}"), 13., 16.)]).inset(4.);
            v.on.item = i.to_string();
            v
        })
        .collect();
    let mut long = View::down("long", 0., items);
    long.on.sort = Some(Sort { axis: Axis::Down, group: String::new(), nest: false });
    let mut scroll = View::new("scroll", Part::Scroll { axis: Axis::Down, stick: false }).style(|s| s.h = Some(Len::Pt(120.)));
    scroll.kids = vec![long];
    scroll.on.scroll = true;
    let mut page = View::new("page", Part::Html { html: "<h1 style='margin:0;font-size:20px'>A page</h1><p style='height:90px;margin:0'>Its words</p>".into() });
    page.on.size = true;
    let mut dismiss = cell("dismiss", &|o| (o.dismiss, o.trap, o.focus) = (true, true, Some(Focus::Tab)));
    dismiss.kids.extend([pressed("first", "First"), pressed("second", "Second")]);
    View::down(
        "more",
        0.,
        vec![
            cell("again", &|o| o.again = true),
            cell("fill", &|o| o.hold = Some(600)),
            cell("files", &|o| o.files = Some(Files { accept: ".txt,image/*".into(), many: true })),
            scroll.edge(2, Weight::Hair),
            dismiss,
            page,
            View::new("widget", Part::Widget { app: "hello".into(), name: "notes".into(), input: json!({}) }),
        ],
    )
}

/// What the contract's last round brought: items that go in one another, a wheel of its own, several
/// shortcuts, a named menu, pages one under another, a
/// field that's only read and one that tells its caret, times that hold none, a sorted column.
fn last() -> View {
    use switch_view::view::*;
    let words = |id: &str, t: &str| View::words(id, t, 13., 16.);
    let cell = |id: &str, f: &dyn Fn(&mut On)| {
        let mut v = View::down(id, 0., vec![words(&format!("{id}.t"), id)]).inset(8.).edge(2, Weight::Hair);
        f(&mut v.on);
        v
    };
    let mut nest = View::down(
        "nest",
        0.,
        ["Taxes", "Lease", "House"]
            .iter()
            .map(|t| {
                let mut v = View::down(format!("nest.{t}"), 0., vec![words(&format!("nest.{t}.t"), t)]).inset(6.);
                v.on.item = t.to_string();
                v
            })
            .collect(),
    );
    nest.on.sort = Some(Sort { axis: Axis::Down, group: "tree".into(), nest: true });
    let mut wheel = View::down("wheel", 0., vec![words("wheel.t", "wheel")]).inset(8.).edge(2, Weight::Hair);
    wheel.on.wheel = true;
    let item = |id: &str, label: &str, heading: bool| MenuItem { id: id.into(), label: label.into(), heading, ..Default::default() };
    let mut menu = View::new("named", Part::Menu { items: vec![item("", "Sort by", true), item("name", "Name", false), item("date", "Date", false), item("", "Show", true), item("all", "Everything", false)], context: false });
    menu.kids = vec![pressed("named.key", "Sort")];
    let mut hover = View::new("late", Part::Popup { open: false, side: Side::Bottom, align: Align::Start, hover: true, match_width: false, delay: 700 });
    hover.kids = vec![words("late.by", "Rest on it"), words("late.in", "It came")];
    let mut pager = View::new("down", Part::Pager { index: 1, per: 1, down: true });
    pager.kids = vec![
        View::down("page.1", 0., vec![words("page.1.t", "The first")]).inset(8.),
        View::down("page.2", 4., vec![words("page.2.a", "The second"), words("page.2.b", "of two lines")]).inset(8.),
        View::down("page.3", 0., vec![words("page.3.t", "The third")]).inset(8.),
    ];
    let field = |id: &str, f: Field| View::new(id, Part::Field(f)).inset(4.);
    let when = |id: &str, date: bool, time: bool, says: &str| View::new(id, Part::When { value: String::new(), date, time, min: String::new(), max: String::new(), placeholder: says.into(), cycle: 0, seconds: false }).inset(4.);
    let mut column = View::down("column", 0., vec![words("column.t", "Amount")]).inset(8.);
    (column.said.role, column.said.rising) = (Some(Role::ColumnHeader), Some(false));
    let mut nav = View::across("nav", 8., vec![words("nav.a", "Home"), words("nav.b", "Files")]).inset(8.);
    (nav.said.role, nav.said.label) = (Some(Role::Navigation), "Places".into());
    let mut feed = View::new("feed", Part::Feed(Feed { tool: "camera".into(), ratio: 3.2, every: 1000, inputs: true, label: "The door".into(), error: "The door didn't open: it's held shut".into(), ..Default::default() }));
    feed.kids = vec![words("feed.plate", "Front door"), View::across("feed.band", 8., vec![words("feed.b", "Locked")]).inset(8.)];
    View::down(
        "last",
        0.,
        vec![
            nest.edge(2, Weight::Hair),
            wheel,
            cell("either", &|o| (o.press, o.shortcut) = (true, "mod+k mod+p".into())),
            menu.inset(4.),
            hover.inset(4.),
            pager.edge(2, Weight::Hair),
            field("fixed", Field { value: "Read, never changed".into(), fixed: true, lines: (1, 1), ..Default::default() }),
            field("tells", Field { value: "héllo you".into(), tells: true, seq: 1, caret: Some(2), lines: (1, 1), ..Default::default() }),
            when("day", true, false, "Pick a day"),
            when("hour", false, true, "Any time"),
            when("both", true, true, "No date yet"),
            nav,
            column,
            feed,
        ],
    )
}

fn cases(dir: Option<&str>) -> Vec<Case> {
    let only: Vec<String> = std::env::var("SWITCH_GPUI_ONLY").unwrap_or_default().split(',').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let sides = std::env::var("SWITCH_GPUI_SIDES").unwrap_or_else(|_| "old,new".into());
    let mut out: Vec<Case> = dir
        .and_then(|d| std::fs::read_dir(d).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let file = e.path();
            let n = file.file_name()?.to_str()?.to_string();
            let (name, side) = match (n.strip_suffix(".old.json"), n.strip_suffix(".new.json")) {
                (Some(n), _) => (n, "old"),
                (_, Some(n)) => (n, "new"),
                _ => return None,
            };
            (sides.split(',').any(|s| s == side) && (only.is_empty() || only.iter().any(|o| name.starts_with(o.as_str())))).then(|| Case { name: name.into(), side, of: Of::File(file.clone()) })
        })
        .collect();
    if dir.is_none() {
        out = samples().into_iter().filter(|c| only.is_empty() || only.iter().any(|o| c.name.starts_with(o.as_str()))).collect();
    }
    out.sort_by(|a, b| (&a.name, a.side).cmp(&(&b.name, b.side)));
    // `1/3`: every third of them from the second, so three of these share them.
    let part = std::env::var("SWITCH_GPUI_PART").ok().and_then(|p| p.split_once('/').and_then(|(i, n)| Some((i.parse::<usize>().ok()?, n.parse::<usize>().ok()?))));
    if let Some((i, n)) = part.filter(|(_, n)| *n > 0) {
        let mut at = 0;
        out.retain(|_| {
            at += 1;
            (at - 1) % n == i
        });
    }
    out
}

/// Draws them when it's asked to: whether it was.
pub fn run(cx: &mut App) -> bool {
    let dir = std::env::var("SWITCH_GPUI_PAIRS").ok();
    let Ok(out) = std::env::var("SWITCH_GPUI_SHOT") else { return false };
    if dir.is_none() && std::env::var_os("SWITCH_GPUI_SAMPLES").is_none() {
        return false;
    }
    #[cfg(not(target_os = "macos"))]
    crate::platform::fonts(cx);
    let widths: Vec<f32> = std::env::var("SWITCH_GPUI_WIDTHS").unwrap_or_else(|_| "260,400,700".into()).split(',').filter_map(|w| w.trim().parse().ok()).collect();
    let _ = std::fs::create_dir_all(&out);
    let high = Rc::new(Cell::new(0.));
    let seen = high.clone();
    let bounds = Bounds { origin: gpui::point(px(0.), px(30.)), size: size(px(760.), px(700.)) };
    let opening = cx.open_window(WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), titlebar: None, ..Default::default() }, move |_, cx| cx.new(|_| Board { case: None, width: 0., high: seen, held: None, beside: None }));
    cx.spawn(async move |cx| {
        let Ok(window) = opening.await else { return };
        let _ = cx.update_window(window.into(), |_, window, cx| {
            cx.activate(true);
            window.activate_window();
        });
        let rest = async |cx: &mut gpui::AsyncApp, ms: u64| cx.background_executor().timer(Duration::from_millis(ms)).await;
        rest(cx, 500).await;
        let mut n = 0;
        let mut saving = Vec::new();
        let cases = cases(dir.as_deref());
        if let Some(steps) = std::env::var("SWITCH_GPUI_DRIVE_JOT").ok().and_then(|f| std::fs::read_to_string(f).ok()) {
            if let Some(case) = cases.into_iter().next() {
                drive(window, case, widths.first().copied().unwrap_or(400.), &steps, &out, cx).await;
            }
            cx.update(|cx| cx.quit());
            return;
        }
        for case in cases {
            for w in &widths {
                for dark in [false, true] {
                    let at = format!("{}.{}.{w}.{}", case.name, case.side, if dark { "dark" } else { "light" });
                    high.set(0.);
                    // What floats is drawn over a window of the size asked for.
                    if matches!(case.of, Of::View(_, true)) {
                        let _ = cx.update_window(window.into(), |_, window, _| window.resize(size(px(*w), px(420.))));
                    }
                    let _ = window.update(cx, |b: &mut Board, window, cx| {
                        let look = sized(Look::of_side(&crate::theme::Held::theme(cx), dark));
                        cx.set_global(look);
                        b.case = Some(case.clone());
                        b.width = *w;
                        window.refresh();
                        cx.notify();
                    });
                    // Its size, then a picture of all of it: a chart lays out to the width it was given.
                    for _ in 0..4 {
                        rest(cx, 50).await;
                        let h = high.get();
                        let _ = cx.update_window(window.into(), |_, window, _| {
                            let s = window.viewport_size();
                            if h > f32::from(s.height) {
                                window.resize(size(px(760.), px(h.ceil())));
                            }
                            window.refresh();
                        });
                    }
                    rest(cx, 50).await;
                    // What the engine made of it at this width, beside its first picture.
                    if case.side == "new" && !dark && matches!(case.of, Of::File(_)) {
                        let tree = window.update(cx, |b: &mut Board, _, cx| b.held.as_ref().and_then(|(_, h)| h.update(cx, |h, _| serde_json::to_string(&*h.view())).ok())).ok().flatten();
                        let _ = std::fs::write(format!("{out}/{}.{w}.json", case.name), tree.unwrap_or_default());
                    }
                    let img = cx.update_window(window.into(), |_, window, _| (window.scale_factor(), window.viewport_size(), taken(window)));
                    if let Ok((s, room, Some(img))) = img {
                        let whole = matches!(case.of, Of::View(_, true));
                        let (cw, ch) = if whole { (img.width(), img.height()) } else { (((w * s) as u32).min(img.width()), ((high.get().ceil() * s) as u32).min(img.height())) };
                        if high.get() > f32::from(room.height) + 1. {
                            eprintln!("cut short: {at}, {} of {}", f32::from(room.height), high.get());
                        }
                        if cw > 0 && ch > 0 {
                            let to = format!("{out}/{at}.png");
                            saving.push(cx.background_executor().spawn(async move { image::imageops::crop_imm(&img, 0, 0, cw, ch).to_image().save(to).is_ok() }));
                            n += 1;
                        } else {
                            eprintln!("nothing drawn: {at}");
                        }
                    }
                }
            }
        }
        for saved in saving {
            if !saved.await {
                n -= 1;
            }
        }
        eprintln!("pictures: {n} in {out}");
        cx.update(|cx| cx.quit());
    })
    .detach();
    cx.activate(true);
    true
}

/// Steps done to a widget by its views' ids: `move ID`, `press ID`, `double ID`, `right ID`, `hold ID MS`,
/// `drag ID DX DY [MS]` (`grab` and `drop` its two ends), `wheel ID DX DY [mod]`, `pinch ID BY`, `key
/// STROKE`, `held STROKE N` (the keyboard's own events, `N` of them), `aside STROKE` (in another window), `copy WORDS`, `type WORDS`, `files ID PATH ..`, `wait MS`, `picture NAME`, `screen NAME`,
/// `tree NAME`. A place in a view is its middle, or `ID@X,Y` of its
/// width and height.
async fn drive(window: gpui::WindowHandle<Board>, case: Case, width: f32, steps: &str, out: &str, cx: &mut gpui::AsyncApp) {
    let _ = window.update(cx, |b, window, cx| {
        let look = sized(Look::of_side(&crate::theme::Held::theme(cx), std::env::var_os("SWITCH_GPUI_DARK").is_some()));
        cx.set_global(look);
        (b.case, b.width) = (Some(case), width);
        window.resize(size(px(width), px(700.)));
        cx.notify();
    });
    let rest = async |cx: &mut gpui::AsyncApp, ms: u64| cx.background_executor().timer(Duration::from_millis(ms)).await;
    let _ = window.update(cx, |b, _, cx| {
        for (_, h) in b.held.iter().chain(&b.beside) {
            *h.read(cx).shared.seek.borrow_mut() = Some("*".into());
        }
        cx.notify();
    });
    rest(cx, 500).await;
    let mut at = Point::<Pixels>::default();
    let send = |cx: &mut gpui::AsyncApp, e: PlatformInput| {
        let _ = cx.update_window(window.into(), move |_, window, cx| {
            window.dispatch_event(e, cx);
            window.refresh();
        });
    };
    let moved = |at, held: bool| PlatformInput::MouseMove(gpui::MouseMoveEvent { position: at, pressed_button: held.then_some(MouseButton::Left), modifiers: Modifiers::default() });
    let down = |at, button, n| PlatformInput::MouseDown(gpui::MouseDownEvent { button, position: at, click_count: n, ..Default::default() });
    let up = |at, button, n| PlatformInput::MouseUp(gpui::MouseUpEvent { button, position: at, click_count: n, ..Default::default() });
    for line in steps.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')) {
        eprintln!("> {line}");
        let (what, rest_of) = line.split_once(' ').unwrap_or((line, ""));
        let args: Vec<&str> = rest_of.split_whitespace().collect();
        let n = |i: usize| args.get(i).and_then(|a| a.parse::<f32>().ok()).unwrap_or(0.);
        let find = |cx: &mut gpui::AsyncApp, name: &str| {
            let (id, share) = name.split_once('@').unwrap_or((name, "0.5,0.5"));
            let (sx, sy) = share.split_once(',').and_then(|(x, y)| Some((x.parse::<f32>().ok()?, y.parse::<f32>().ok()?))).unwrap_or((0.5, 0.5));
            let (beside, id) = id.strip_prefix("beside:").map_or((false, id), |id| (true, id));
            let (inside, id) = id.strip_prefix("inside:").map_or((false, id), |id| (true, id));
            let found = window
                .update(cx, |b, _, cx| {
                    let shared = &if beside { &b.beside } else { &b.held }.as_ref()?.1.read(cx).shared;
                    if !inside {
                        return shared.box_of(id);
                    }
                    shared.nested.borrow().values().flatten().find_map(|(_, h)| h.read(cx).shared.box_of(id))
                })
                .ok()
                .flatten();
            if found.is_none() {
                let ids = window.update(cx, |b, _, cx| b.held.as_ref().map(|(_, h)| h.read(cx).shared.boxes.borrow().keys().cloned().collect::<Vec<_>>().join(" "))).ok().flatten();
                eprintln!("no view {id}, of {}", ids.unwrap_or_default());
            }
            found.map(|b| b.origin + gpui::point(b.size.width * sx, b.size.height * sy))
        };
        if matches!(what, "move" | "press" | "double" | "right" | "hold" | "drag" | "grab" | "wheel" | "pinch" | "files") {
            let Some(to) = find(cx, args.first().copied().unwrap_or_default()) else { continue };
            at = to;
            send(cx, moved(at, false));
            rest(cx, 60).await;
        }
        match what {
            "press" | "right" | "double" => {
                let button = if what == "right" { MouseButton::Right } else { MouseButton::Left };
                for i in 1..=if what == "double" { 2 } else { 1 } {
                    send(cx, down(at, button, i));
                    rest(cx, 30).await;
                    send(cx, up(at, button, i));
                }
            }
            "hold" => {
                send(cx, down(at, MouseButton::Left, 1));
                rest(cx, n(1) as u64).await;
                send(cx, up(at, MouseButton::Left, 1));
            }
            "grab" | "drag" => {
                send(cx, down(at, MouseButton::Left, 1));
                rest(cx, 30).await;
                let (from, by, frames) = (at, gpui::point(px(n(1)), px(n(2))), (n(3) / 16.).max(12.) as u32);
                for f in 1..=frames {
                    at = from + by * (f as f32 / frames as f32);
                    send(cx, moved(at, true));
                    rest(cx, 16).await;
                }
                if what == "drag" {
                    send(cx, up(at, MouseButton::Left, 1));
                }
            }
            // A file let go of over it, from outside the window.
            "files" => {
                let paths = gpui::ExternalPaths(args[1..].iter().map(PathBuf::from).collect());
                send(cx, PlatformInput::FileDrop(gpui::FileDropEvent::Entered { position: at, paths }));
                rest(cx, 60).await;
                send(cx, PlatformInput::FileDrop(gpui::FileDropEvent::Pending { position: at }));
                rest(cx, 200).await;
                send(cx, PlatformInput::FileDrop(gpui::FileDropEvent::Submit { position: at }));
            }
            "drop" => send(cx, up(at, MouseButton::Left, 1)),
            "wheel" => {
                let modifiers = if args.get(3) == Some(&"mod") { if cfg!(target_os = "macos") { Modifiers::command() } else { Modifiers::control() } } else { Modifiers::default() };
                send(cx, PlatformInput::Scroll(gpui::ScrollEvent { position: at, delta: gpui::ScrollDelta::Pixels(gpui::point(px(n(1)), px(n(2)))), modifiers, ..Default::default() }));
            }
            "pinch" => send(cx, PlatformInput::Pinch(gpui::PinchEvent { position: at, delta: n(1), phase: gpui::TouchPhase::Moved, modifiers: Modifiers::default() })),
            "key" | "type" => {
                let strokes: Vec<String> = if what == "key" { args.iter().map(|a| a.to_string()).collect() } else { rest_of.chars().map(|c| if c == ' ' { "space".into() } else { c.to_string() }).collect() };
                for k in strokes {
                    let _ = cx.update_window(window.into(), move |_, window, cx| {
                        let stroke = gpui::Keystroke::parse_with_os(&k, if cfg!(windows) { gpui::OperatingSystem::Windows } else { gpui::OperatingSystem::Mac }).ok();
                        if let Some(k) = stroke {
                            window.dispatch_keystroke(k.clone(), cx);
                            window.dispatch_event(PlatformInput::KeyUp(gpui::KeyUpEvent { keystroke: k }), cx);
                        }
                        window.refresh();
                    });
                    rest(cx, 40).await;
                }
            }
            #[cfg(target_os = "macos")]
            "held" => {
                held_down(args.first().copied().unwrap_or_default(), n(1) as u32);
                rest(cx, 300).await;
            }
            "copy" => cx.update(|cx| cx.write_to_clipboard(gpui::ClipboardItem::new_string(rest_of.replace("\\n", "\n")))),
            "aside" => {
                struct Empty;
                impl Render for Empty {
                    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
                        div()
                    }
                }
                let stroke = gpui::Keystroke::parse_with_os(rest_of, if cfg!(windows) { gpui::OperatingSystem::Windows } else { gpui::OperatingSystem::Mac }).ok();
                let opening = cx.update(|cx| cx.open_window(WindowOptions::default(), |_, cx| cx.new(|_| Empty)));
                if let (Ok(other), Some(k)) = (opening.await, stroke) {
                    rest(cx, 200).await;
                    let _ = cx.update_window(other.into(), |_, window, cx| {
                        window.dispatch_keystroke(k, cx);
                        window.remove_window();
                    });
                }
            }
            "wait" => rest(cx, n(0) as u64).await,
            // What a screen reader is told, as JSON; the first asks for it.
            "tree" => {
                let _ = cx.update_window(window.into(), |_, window, _| {
                    // As VoiceOver would ask the window for it.
                    #[cfg(target_os = "macos")]
                    if let Some(v) = crate::platform::appkit::ns_window(window).and_then(|w| w.contentView()) {
                        // SAFETY: the window's live content view, on the main thread.
                        let _: *mut objc2::runtime::AnyObject = unsafe { objc2::msg_send![&*v, accessibilityChildren] };
                    }
                    window.refresh();
                });
                rest(cx, 300).await;
                let _ = cx.update_window(window.into(), |_, window, _| std::fs::write(format!("{out}/{rest_of}.json"), window.debug_a11y_tree_json().unwrap_or_default()));
            }
            // The screen itself, a page in it too.
            "screen" if cfg!(target_os = "macos") => {
                rest(cx, 600).await;
                let _ = std::process::Command::new("screencapture").args(["-x", &format!("{out}/{rest_of}.png")]).status();
            }
            "picture" | "screen" => {
                rest(cx, if what == "screen" { 600 } else { 120 }).await;
                if let Ok(Some(img)) = cx.update_window(window.into(), |_, window, _| taken(window)) {
                    let _ = img.save(format!("{out}/{rest_of}.png"));
                }
            }
            _ => {}
        }
        rest(cx, 60).await;
    }
}

/// The window as a picture.
#[cfg(not(windows))]
fn taken(window: &Window) -> Option<image::RgbaImage> {
    window.render_to_image().ok()
}

/// The window as a picture: Windows' own of it, as gpui draws none there.
#[cfg(windows)]
fn taken(window: &Window) -> Option<image::RgbaImage> {
    use windows_sys::Win32::Foundation::{HWND, RECT};
    use windows_sys::Win32::Graphics::Gdi::{BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, GdiFlush, HDC, SelectObject};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetClientRect;
    #[link(name = "user32")]
    unsafe extern "system" {
        fn PrintWindow(window: HWND, onto: HDC, how: u32) -> i32;
    }
    const CLIENT: u32 = 1;
    /// What's composed too, which is all that gpui draws.
    const FULL: u32 = 2;
    let hwnd = crate::platform::appkit::hwnd(window)?;
    // SAFETY: the app's own live window, on its thread; the bitmap is read before it's let go of, as large as it was made.
    unsafe {
        let mut r: RECT = std::mem::zeroed();
        if GetClientRect(hwnd, &mut r) == 0 || r.right <= 0 || r.bottom <= 0 {
            return None;
        }
        let (w, h) = (r.right, r.bottom);
        let mut info: BITMAPINFO = std::mem::zeroed();
        info.bmiHeader = BITMAPINFOHEADER { biSize: size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB, ..info.bmiHeader };
        let dc = CreateCompatibleDC(std::ptr::null_mut());
        let mut bits = std::ptr::null_mut();
        let map = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        let mut img = None;
        if !map.is_null() && !bits.is_null() {
            let was = SelectObject(dc, map);
            if PrintWindow(hwnd, dc, CLIENT | FULL) != 0 {
                GdiFlush();
                let bgra = std::slice::from_raw_parts(bits.cast::<[u8; 4]>(), (w * h) as usize);
                img = image::RgbaImage::from_raw(w as u32, h as u32, bgra.iter().flat_map(|[b, g, r, _]| [*r, *g, *b, 255]).collect());
            }
            SelectObject(dc, was);
            DeleteObject(map);
        }
        DeleteDC(dc);
        img
    }
}

/// A key held down as the keyboard sends it: down, down again and again, and up.
#[cfg(target_os = "macos")]
fn held_down(stroke: &str, times: u32) {
    use objc2_app_kit::{NSApplication, NSEvent, NSEventModifierFlags, NSEventType};
    use objc2_foundation::{MainThreadMarker, NSPoint, NSString};
    let Some(mtm) = MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(mtm);
    let Some(window) = app.keyWindow() else { return eprintln!("no window has the keyboard") };
    const CODES: &str = "asdfhgzxcv bqweryt123465=97-80]ou[ip lj'k;\\,/nm.";
    let Some(key) = stroke.chars().last() else { return };
    let mut flags = NSEventModifierFlags::empty();
    for (name, flag) in [("cmd-", NSEventModifierFlags::Command), ("shift-", NSEventModifierFlags::Shift), ("ctrl-", NSEventModifierFlags::Control)] {
        if stroke.contains(name) {
            flags |= flag;
        }
    }
    let c = NSString::from_str(&key.to_string());
    let code = CODES.find(key).unwrap_or_default() as u16;
    for i in 0..=times {
        let kind = if i == times { NSEventType::KeyUp } else { NSEventType::KeyDown };
        // SAFETY: NSEvent's own maker of a key event, given each of its parts.
        let e: Option<objc2::rc::Retained<NSEvent>> = unsafe {
            objc2::msg_send![objc2::class!(NSEvent), keyEventWithType: kind, location: NSPoint::new(0., 0.), modifierFlags: flags, timestamp: 0f64, windowNumber: window.windowNumber(), context: std::ptr::null::<objc2::runtime::AnyObject>(), characters: &*c, charactersIgnoringModifiers: &*c, isARepeat: i > 0 && i < times, keyCode: code]
        };
        if let Some(e) = e {
            app.postEvent_atStart(&e, false);
        }
    }
}
