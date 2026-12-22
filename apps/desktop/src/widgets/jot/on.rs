//! What a view answers to: the pointer, the keyboard's focus (its keys go through the holder), files,
//! its box, and what a screen reader says of it. What's held (a drag, an item, a rectangle) is the
//! holder's to follow, wherever the pointer goes.

use std::time::{Duration, Instant};

use gpui::{AnyElement, App, Bounds, Div, ElementId, ExternalPaths, Hsla, InteractiveElement, IntoElement, KeyDownEvent, Modifiers, MouseButton, ParentElement, PathPromptOptions, Pixels, Point, SharedString, Stateful, StatefulInteractiveElement, Styled, Window, anchored, canvas, deferred, div, point, px, relative, size};
use switch_ui::kit;
use switch_ui::look::Look;
use switch_view::event::{Dropped, Event};
use switch_view::view::{Axis, Files, Focus, Part, Role, View};

use super::draw::{self, Pen, restyled};
use super::holder::{Drag, Drop, Item, Lasso, List, Shared, Sorting};
use super::keys;

/// A held key's first repeat, and each after.
const AGAIN: (u64, u64) = (400, 80);

/// Whether ⌘ is held, Ctrl on a PC.
fn main(m: &gpui::Modifiers) -> bool {
    if cfg!(target_os = "macos") { m.platform } else { m.control }
}

pub fn mods(m: &Modifiers) -> Vec<String> {
    let main = if cfg!(target_os = "macos") { m.platform } else { m.control };
    [(m.shift, "shift"), (main, "mod"), (m.alt, "alt")].into_iter().filter(|(on, _)| *on).map(|(_, n)| n.to_string()).collect()
}

pub fn between(a: Point<Pixels>, b: Point<Pixels>) -> Bounds<Pixels> {
    let (x, y) = (a.x.min(b.x), a.y.min(b.y));
    Bounds::new(point(x, y), size((a.x - b.x).abs(), (a.y - b.y).abs()))
}

/// An address opened as the chat opens one: the web's in the browser, the app's own in the app.
pub fn open(href: &str, window: &mut Window, cx: &mut App) {
    if ["https://", "http://", "mailto:", "tel:", "switch", "#", "/"].iter().any(|s| href.starts_with(s)) {
        crate::chat::on_link()(href, window, cx);
    }
}

fn role(r: Role) -> gpui::Role {
    use gpui::Role as G;
    match r {
        Role::Button => G::Button,
        Role::Link => G::Link,
        Role::Heading => G::Heading,
        Role::List => G::List,
        Role::ListItem => G::ListItem,
        Role::ListBox => G::ListBox,
        Role::Option => G::ListBoxOption,
        Role::Tree => G::Tree,
        Role::TreeItem => G::TreeItem,
        Role::Table => G::Table,
        Role::Row => G::Row,
        Role::Cell => G::Cell,
        Role::ColumnHeader => G::ColumnHeader,
        Role::Tab => G::Tab,
        Role::TabList => G::TabList,
        Role::TabPanel => G::TabPanel,
        Role::Toolbar => G::Toolbar,
        Role::Menu => G::Menu,
        Role::MenuItem => G::MenuItem,
        Role::CheckBox => G::CheckBox,
        Role::Radio => G::RadioButton,
        Role::RadioGroup => G::RadioGroup,
        Role::Slider => G::Slider,
        Role::Progress => G::ProgressIndicator,
        Role::Image => G::Image,
        Role::Group => G::Group,
        Role::Status => G::Status,
        Role::Alert => G::Alert,
        Role::Dialog => G::Dialog,
        Role::Navigation => G::Navigation,
    }
}

/// What a screen reader says of it.
fn said(mut d: Stateful<Div>, v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let s = &v.said;
    if let Some(now) = s.live {
        // Said as its words change: never as it first shows.
        let words = keys::words(v);
        let last = p.at(&v.id).state("said", window, cx, |_, _| words.clone());
        if *last.read(cx) != words {
            last.update(cx, |l, _| *l = words.clone());
            window.defer(cx, move |window, cx| {
                use ui_sdk::foundation::platform::{AnnouncePriority, announce_with};
                announce_with(&words, if now { AnnouncePriority::Assertive } else { AnnouncePriority::Polite }, window, cx);
            });
        }
    }
    if p.hushed || s.hidden {
        return d;
    }
    // Pressed, it's a button named by what's in it, unless it says what else it is.
    let presses = v.on.press || v.on.hold.is_some() || v.on.again;
    let own = matches!(v.part, Part::Key { .. });
    // A control says its own name on what takes its press.
    let speaks = matches!(v.part, Part::Switch { .. } | Part::Check { .. } | Part::Slider { .. } | Part::Segmented { .. } | Part::Select { .. } | Part::When { .. } | Part::Wheel { .. } | Part::Field(_) | Part::Entry { .. } | Part::Image { .. });
    if speaks && s.role.is_none() {
        return if s.hint.is_empty() { d } else { d.aria_description(s.hint.clone()) };
    }
    let r = s.role.map(role).or(presses.then_some(gpui::Role::Button)).or((own).then_some(gpui::Role::Button)).or((!s.label.is_empty()).then_some(gpui::Role::Group));
    let Some(r) = r else { return d };
    d = d.role(r);
    let names = !s.label.is_empty() || presses || own || matches!(s.role, Some(Role::Heading | Role::Link | Role::Option | Role::Tab | Role::MenuItem | Role::Cell | Role::ColumnHeader | Role::ListItem | Role::TreeItem | Role::CheckBox | Role::Radio | Role::Status));
    if names {
        d = d.aria_label(keys::words(v));
    }
    // gpui has no sort direction to give a column: it's said as its value.
    let sorted = s.rising.map(|up| if up { "ascending" } else { "descending" });
    let value = [Some(s.value.as_str()).filter(|v| !v.is_empty()), sorted].into_iter().flatten().collect::<Vec<_>>().join(", ");
    if !value.is_empty() {
        d = d.aria_value(value);
    }
    if !s.hint.is_empty() {
        d = d.aria_description(s.hint.clone());
    }
    if let Some(on) = s.checked {
        d = d.aria_toggled(if on { gpui::Toggled::True } else { gpui::Toggled::False });
    }
    if let Some(on) = s.open {
        d = d.aria_expanded(on);
    }
    if let Some(on) = s.picked {
        d = d.aria_selected(on);
    }
    if let Some(n) = s.level {
        d = d.aria_level(n as usize);
    }
    if !v.on.shortcut.is_empty() {
        d = d.aria_keyshortcuts(v.on.shortcut.clone());
    }
    d
}

/// What a file is by its name, as a browser says it.
fn mime_of(name: &str) -> &'static str {
    match name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "heic" => "image/heic",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "csv" => "text/csv",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "html" | "htm" => "text/html",
        "zip" => "application/zip",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "stl" => "model/stl",
        "3mf" => "model/3mf",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "",
    }
}

/// Whether a file is one HTML's `accept` takes.
pub fn accepts(accept: &str, name: &str, kind: &str) -> bool {
    let mut any = false;
    for a in accept.split(',').map(str::trim).filter(|a| !a.is_empty()) {
        any = true;
        let fits = match a.strip_suffix("/*") {
            _ if a.starts_with('.') => name.to_lowercase().ends_with(&a.to_lowercase()),
            Some(family) => kind.split('/').next() == Some(family),
            None => kind == a,
        };
        if fits {
            return true;
        }
    }
    !any
}

fn dropped(paths: &[std::path::PathBuf], f: &Files) -> Vec<Dropped> {
    let all = paths.iter().filter_map(|p| {
        let about = std::fs::metadata(p).ok().filter(std::fs::Metadata::is_file)?;
        let name = p.file_name()?.to_string_lossy().to_string();
        let kind = mime_of(&name).to_string();
        accepts(&f.accept, &name, &kind).then_some(Dropped { name, size: about.len() as f64, kind })
    });
    if f.many { all.collect() } else { all.take(1).collect() }
}

/// A hold on its way: since when, and whether it's done what it does.
#[derive(Default)]
struct Held {
    since: Option<Instant>,
}

/// A press that repeats while it's held: which one it is.
#[derive(Default)]
struct Repeat(u64);

/// A view's box, with everything it answers to.
pub fn answer(mut d: Stateful<Div>, v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let on = &v.on;
    let s = &v.style;
    if p.ghost {
        return d.into_any_element();
    }
    d = said(d, v, p, window, cx);
    let off = v.said.off;
    let id: SharedString = v.id.clone().into();
    let at = p.at(&v.id);
    // A key presses without being asked to, unless it's held; one whose call is out doesn't.
    let key = matches!(v.part, Part::Key { .. });
    let control = key || matches!(v.part, Part::Switch { .. } | Part::Check { .. });
    let busy = matches!(v.part, Part::Key { busy: true, .. });
    let press = (on.press || key && on.hold.is_none() && !on.again) && !busy;
    let presses = (press || on.hold.is_some() || on.again || on.files.is_some()) && !off;

    // Where it is, for what needs to know: a drag's box, a list's items, what's brought into sight.
    let needs = on.size || on.drag.is_some() || on.zoom || on.sort.is_some() || on.lasso || on.focus.is_some() || !on.item.is_empty() || matches!(v.part, Part::Canvas { .. } | Part::Shader { .. });
    let sought = p.shared.seek.borrow().as_deref().is_some_and(|s| s == v.id || s == "*");
    if needs || sought {
        let (shared, me, id, item, list, tells) = (p.shared.clone(), p.me.clone(), v.id.clone(), on.item.clone(), p.list.clone(), on.size);
        let sort = (on.sort.is_some() || on.lasso).then(|| on.sort.as_ref().map(|s| (s.axis, s.group.clone(), s.nest)).unwrap_or((Axis::Both, String::new(), false)));
        let zoom = l.zoom;
        d = d.child(
            canvas(
                move |b, window, _| {
                    shared.boxes.borrow_mut().insert(id.clone(), b);
                    if let Some((axis, group, nest)) = sort {
                        shared.lists.borrow_mut().push(List { id: id.clone(), axis, group, nest, at: b });
                    }
                    if let Some((list, ..)) = &list
                        && !item.is_empty()
                    {
                        shared.items.borrow_mut().push(Item { list: list.to_string(), item, at: b });
                    }
                    if tells {
                        let root = shared.at.get();
                        let f = |x: Pixels| f32::from(x) / zoom;
                        let now = [f(b.origin.x - root.origin.x), f(b.origin.y - root.origin.y), f(b.size.width), f(b.size.height), 0., 0.];
                        let was = shared.told.borrow_mut().insert(id.clone(), now);
                        if was.is_none_or(|w| w.iter().zip(&now).any(|(a, b)| (a - b).abs() > 0.25)) {
                            window.on_next_frame(move |_, cx| {
                                me.update(cx, |h, cx| h.event(&id, Event::Size { x: now[0], y: now[1], w: now[2], h: now[3] }, cx)).ok();
                            });
                        }
                    }
                },
                |_, _, _, _| {},
            )
            .absolute()
            .top_0()
            .left_0()
            .size_full(),
        );
    }

    // The keyboard: Tab stops on what's pressed, unless it's only sent there.
    let stop = match on.focus {
        Some(Focus::Tab) => Some(true),
        Some(Focus::Quiet) => Some(false),
        None => ((presses || control) && !p.hushed).then_some(true),
    };
    if let Some(stop) = stop.filter(|_| !off) {
        let f = p.shared.focus_of(&v.id, cx);
        let ring = kit::ring(&l);
        let focused = s.focused.clone();
        d = d.track_focus(&f.tab_index(0).tab_stop(stop)).focus_visible(move |s| {
            let s = s.shadow(ring);
            match &focused {
                Some(f) => restyled(s, f),
                None => s,
            }
        });
        // Focused by the keyboard, it's brought into sight in what scrolls it.
    } else if on.trap || on.sort.is_some() {
        d = d.track_focus(&p.shared.focus_of(&v.id, cx).tab_stop(false));
    }

    // Lit under the pointer, as everything a press acts on is; and what Jot's `:hover` adds.
    let lights = presses && !control && !on.quiet;
    if presses && !control {
        d = d.cursor_pointer();
    }
    let grounded = s.paint.bg.is_some() || matches!(v.part, Part::Image { .. } | Part::Canvas { .. } | Part::Shader { .. } | Part::Over);
    if lights && grounded {
        d = d.child(kit::wash(&l, l.z(s.radius)));
    }
    let lights = lights && !grounded;
    match (control, s.hover.clone()) {
        // A key has its own light: this goes over it by its group, as gpui holds one hover.
        (true, Some(h)) => {
            let group = at.tag("lit");
            d = d.group(group.clone()).group_hover(group, move |s| restyled(s, &h));
        }
        (false, h) if lights || h.is_some() => {
            d = d.hover(move |s| {
                let s = if lights { s.bg(l.hover) } else { s };
                h.as_ref().map_or_else(|| s.clone(), |h| restyled(s.clone(), h))
            })
        }
        _ => {}
    }
    if let Some(h) = s.pressed.clone() {
        d = d.active(move |s| restyled(if lights { s.bg(l.hover) } else { s }, &h));
    } else if lights {
        d = d.active(move |s| s.bg(l.hover));
    }
    if let Some(t) = v.tip.clone().filter(|t| !t.is_empty()) {
        d = d.tooltip(kit::tip(t));
    }
    if off || busy {
        return d.into_any_element();
    }

    // Pressed, once and twice.
    if press || on.double || on.files.is_some() || on.again {
        let (p, id, double, again, files) = (p.clone(), id.clone(), on.double, on.again, on.files.clone());
        d = d.on_click(move |e, _, cx| {
            cx.stop_propagation();
            if p.shared.spent.replace(false) {
                return;
            }
            // One that repeats pressed itself as it went down.
            if press && !(again && !e.is_keyboard()) || again && e.is_keyboard() {
                p.send(&id, Event::Press { mods: mods(&e.modifiers()) }, cx);
            }
            if double && e.click_count() == 2 {
                p.send(&id, Event::Double, cx);
            }
            if let Some(f) = &files
                && !press
            {
                pick(&p, &id, f.clone(), cx);
            }
        });
    }
    if on.hover {
        let (p, id) = (p.clone(), id.clone());
        d = d.on_hover(move |on, _, cx| p.send(&id, Event::Hover { on: *on }, cx));
    }
    if let Some(ms) = on.hold {
        d = held(d, ms, &id, p, window, cx);
    }
    if on.again {
        let turn = at.state("again", window, cx, |_, _| Repeat::default());
        let (p, id, up, out) = (p.clone(), id.clone(), turn.clone(), turn.clone());
        d = d
            .on_mouse_down(MouseButton::Left, move |e, _, cx| {
                p.send(&id, Event::Press { mods: mods(&e.modifiers) }, cx);
                let mine = turn.update(cx, |t, _| {
                    t.0 += 1;
                    t.0
                });
                let (p, id, turn, keys) = (p.clone(), id.clone(), turn.downgrade(), mods(&e.modifiers));
                cx.spawn(async move |cx| {
                    let mut wait = AGAIN.0;
                    loop {
                        cx.background_executor().timer(Duration::from_millis(wait)).await;
                        wait = AGAIN.1;
                        if turn.read_with(cx, |t, _| t.0).ok() != Some(mine) {
                            break;
                        }
                        cx.update(|cx| p.send(&id, Event::Press { mods: keys.clone() }, cx));
                    }
                })
                .detach();
            })
            // Heard before its own click, which lets nothing after it hear.
            .capture_any_mouse_up(move |_, _, cx| up.update(cx, |t, _| t.0 += 1))
            .on_mouse_up_out(MouseButton::Left, move |_, _, cx| out.update(cx, |t, _| t.0 += 1));
    }

    // Held, then followed by the holder.
    if let Some(axis) = on.drag {
        let (p, id) = (p.clone(), id.clone());
        d = d.on_mouse_down(MouseButton::Left, move |e, _, cx| {
            cx.stop_propagation();
            p.shared.spent.set(false);
            *p.shared.drag.borrow_mut() = Some(Drag { id: id.to_string(), axis, start: e.position, at: e.position, when: Instant::now(), speed: (0., 0.), going: false, mods: mods(&e.modifiers) });
            p.me.update(cx, |_, cx| cx.notify()).ok();
        });
    }
    if !on.item.is_empty()
        && let Some((list, _, group)) = p.list.clone()
        && sorts(p, &list)
    {
        let (p, item, view) = (p.clone(), on.item.clone(), v.id.clone());
        d = d.on_mouse_down(MouseButton::Left, move |e, _, cx| {
            if p.shared.drag.borrow().is_some() {
                return;
            }
            cx.stop_propagation();
            p.shared.spent.set(false);
            let was = p.shared.box_of(&view).unwrap_or_default();
            *p.shared.sorting.borrow_mut() = Some(Sorting { item: item.clone(), view: view.clone(), from: list.to_string(), group: group.to_string(), start: e.position, at: e.position, was, going: false, over: None });
            p.me.update(cx, |_, cx| cx.notify()).ok();
        });
    }
    if p.shared.sorting.borrow().as_ref().is_some_and(|s| s.going && s.view == v.id) {
        d = d.opacity(0.35);
    }
    if on.lasso {
        let (p, id) = (p.clone(), id.clone());
        d = d.on_mouse_down(MouseButton::Left, move |e, _, cx| {
            // From empty room only: a press on an item is the item's.
            if p.shared.items.borrow().iter().any(|i| i.at.contains(&e.position)) {
                return;
            }
            p.shared.spent.set(false);
            let add = e.modifiers.shift || main(&e.modifiers);
            *p.shared.lasso.borrow_mut() = Some(Lasso { id: id.to_string(), start: e.position, at: e.position, add, going: false, touched: vec![] });
            p.me.update(cx, |_, cx| cx.notify()).ok();
        });
    }
    if on.zoom {
        let (p1, id1, p2, id2) = (p.clone(), id.clone(), p.clone(), id.clone());
        let local = move |p: &Pen, id: &str, at: Point<Pixels>| {
            let b = p.shared.box_of(id).unwrap_or_default();
            (f32::from(at.x - b.origin.x) / l.zoom, f32::from(at.y - b.origin.y) / l.zoom)
        };
        d = d
            .on_pinch(move |e, _, cx| {
                cx.stop_propagation();
                let (x, y) = local(&p1, &id1, e.position);
                p1.send(&id1, Event::Zoom { by: (1. + e.delta).max(0.05), x, y }, cx);
            })
            .on_scroll(move |e, window, cx| {
                if !main(&e.modifiers) {
                    return;
                }
                cx.stop_propagation();
                let (x, y) = local(&p2, &id2, e.position);
                let dy = f32::from(e.delta.pixel_delta(window.line_height()).y);
                p2.send(&id2, Event::Zoom { by: (dy * 0.01).exp(), x, y }, cx);
            });
    }
    if on.wheel {
        let (p, id, zooms) = (p.clone(), id.clone(), on.zoom);
        d = d.on_scroll(move |e, window, cx| {
            if zooms && main(&e.modifiers) {
                return;
            }
            cx.stop_propagation();
            let by = e.delta.pixel_delta(window.line_height());
            p.send(&id, Event::Wheel { dx: f32::from(by.x) / l.zoom, dy: f32::from(by.y) / l.zoom }, cx);
        });
    }
    if matches!(v.part, Part::Canvas { .. } | Part::Shader { .. }) {
        d = pointed(d, &id, p, window, cx);
    }
    if let Some(f) = on.files.clone() {
        let (p1, id1, f1) = (p.clone(), id.clone(), f.clone());
        let (p2, id2) = (p.clone(), id.clone());
        d = d
            .drag_over::<ExternalPaths>(move |s, _, _, _| s.bg(l.hover))
            .on_drop(move |e: &ExternalPaths, _, cx| {
                let files = dropped(e.paths(), &f1);
                if !files.is_empty() {
                    p1.send(&id1, Event::Files { files }, cx);
                }
            })
            .on_action(move |_: &ui_sdk::native::text_field::Paste, _, cx| {
                let mut files = vec![];
                for e in cx.read_from_clipboard().map(|c| c.into_entries().collect::<Vec<_>>()).unwrap_or_default() {
                    match e {
                        gpui::ClipboardEntry::ExternalPaths(paths) => files.extend(dropped(paths.paths(), &f)),
                        gpui::ClipboardEntry::Image(i) => {
                            let kind = i.format.mime_type().to_string();
                            let name = format!("Pasted picture.{}", kind.rsplit('/').next().unwrap_or("png"));
                            if accepts(&f.accept, &name, &kind) {
                                files.push(Dropped { name, size: i.bytes.len() as f64, kind });
                            }
                        }
                        _ => {}
                    }
                }
                if files.is_empty() {
                    cx.propagate();
                } else {
                    p2.send(&id2, Event::Files { files }, cx);
                }
            });
    }
    // A press outside puts away what's open, the last one drawn first. What floats says so itself.
    if on.dismiss && p.top.as_ref() == Some(&id) && !matches!(v.part, Part::Popup { .. } | Part::Modal { .. }) {
        let (p, id) = (p.clone(), id.clone());
        d = d.on_mouse_down_out(move |_, _, cx| p.send(&id, Event::Dismiss, cx));
    }
    d.into_any_element()
}

/// Whether the list an item's in is sorted by hand (rather than only picked from).
fn sorts(p: &Pen, list: &str) -> bool {
    p.sorted.as_deref() == Some(list)
}

/// Picks files for a view, with the system's own panel.
fn pick(p: &Pen, id: &str, f: Files, cx: &mut App) {
    let got = cx.prompt_for_paths(PathPromptOptions { files: true, directories: false, multiple: f.many, prompt: None });
    let (p, id) = (p.clone(), id.to_string());
    cx.spawn(async move |cx| {
        if let Ok(Ok(Some(paths))) = got.await {
            let files = dropped(&paths, &f);
            if !files.is_empty() {
                cx.update(|cx| p.send(&id, Event::Files { files }, cx));
            }
        }
    })
    .detach();
}

/// Held for `ms`, a fill crossing it as it goes; let go before then, it's nothing.
fn held(d: Stateful<Div>, ms: u32, id: &SharedString, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let l = p.look;
    let st = p.at(id).state("hold", window, cx, |_, _| Held::default());
    let gone = st.read(cx).since.map(|t| t.elapsed().as_millis() as f32 / ms.max(1) as f32);
    if let Some(f) = gone {
        if f >= 1. {
            st.update(cx, |h, _| h.since = None);
            p.shared.spent.set(true);
            let (p, id) = (p.clone(), id.clone());
            window.defer(cx, move |_, cx| p.send(&id, Event::Hold, cx));
        } else {
            window.request_animation_frame();
        }
    }
    let start = |st: &gpui::Entity<Held>, cx: &mut App| {
        st.update(cx, |h, cx| {
            h.since = Some(Instant::now());
            cx.notify();
        })
    };
    let stop = |st: &gpui::Entity<Held>, cx: &mut App| {
        if st.read(cx).since.is_some() {
            st.update(cx, |h, cx| {
                h.since = None;
                cx.notify();
            })
        }
    };
    let (s1, s2, s3, s4, s5) = (st.clone(), st.clone(), st.clone(), st.clone(), st);
    let shared = p.shared.clone();
    d.overflow_hidden()
        .on_mouse_down(MouseButton::Left, move |_, _, cx| {
            shared.spent.set(false);
            start(&s1, cx)
        })
        .capture_any_mouse_up(move |_, _, cx| stop(&s2, cx))
        .on_mouse_up_out(MouseButton::Left, move |_, _, cx| stop(&s3, cx))
        .on_key_down(move |e: &KeyDownEvent, _, cx| {
            if matches!(e.keystroke.key.as_str(), "enter" | "space") && !e.is_held && !e.keystroke.modifiers.modified() {
                start(&s4, cx);
            }
        })
        .on_key_up(move |_, _, cx| stop(&s5, cx))
        .children(gone.filter(|f| *f < 1.).map(|f| div().absolute().top_0().left_0().h_full().w(relative(f)).bg(l.ink.opacity(0.16))))
}

/// The pointer on a drawing, in its own box.
fn pointed(d: Stateful<Div>, id: &SharedString, p: &Pen, window: &mut Window, cx: &mut App) -> Stateful<Div> {
    let zoom = p.look.zoom;
    // Pressed on it: let go anywhere, it hears.
    let on = p.at(id).state("pointed", window, cx, |_, _| std::rc::Rc::new(std::cell::Cell::new(false))).read(cx).clone();
    let tell = {
        let (p, id) = (p.clone(), id.clone());
        move |kind: &str, at: Point<Pixels>, cx: &mut App| {
            let b = p.shared.box_of(&id).unwrap_or_default();
            p.send(&id, Event::Pointer { kind: kind.into(), x: f32::from(at.x - b.origin.x) / zoom, y: f32::from(at.y - b.origin.y) / zoom }, cx);
        }
    };
    let (down, moved, up, away, out) = (tell.clone(), tell.clone(), tell.clone(), tell.clone(), tell);
    let (on1, on2, on3) = (on.clone(), on.clone(), on);
    d.child(
        div()
            .id(ElementId::Name(format!("{id}-pointed").into()))
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .on_mouse_down(MouseButton::Left, move |e, _, cx| {
                on1.set(true);
                down("down", e.position, cx);
            })
            .on_mouse_move(move |e, _, cx| moved("move", e.position, cx))
            .on_mouse_up(MouseButton::Left, move |e, _, cx| {
                on2.set(false);
                up("up", e.position, cx);
            })
            .on_mouse_up_out(MouseButton::Left, move |e, _, cx| {
                if on3.replace(false) {
                    away("up", e.position, cx);
                }
            })
            .on_mouse_exit(move |e, _, cx| out("leave", e.position, cx)),
    )
}

/// Where an item held over the lists would drop: the list under it of its own or its group, and its
/// place there, as that list is without it, or the item it would go in.
pub fn over(shared: &Shared, s: &Sorting) -> Option<Drop> {
    let lists = shared.lists.borrow();
    // A list inside the item itself is no place for it.
    let own = shared.box_of(&s.view).unwrap_or_default();
    let inside = |l: &List| l.id != s.from && l.at.origin.y >= own.origin.y && l.at.bottom() <= own.bottom() && l.at.origin.x >= own.origin.x && l.at.right() <= own.right();
    let takes = |l: &&List| l.id == s.from || (!s.group.is_empty() && l.group == s.group && !inside(l));
    // Under the pointer the smallest; past every list's edge, its own still.
    let list = lists
        .iter()
        .filter(takes)
        .filter(|l| l.at.contains(&s.at))
        .min_by(|a, b| (f32::from(a.at.size.width) * f32::from(a.at.size.height)).total_cmp(&(f32::from(b.at.size.width) * f32::from(b.at.size.height))))
        .or_else(|| lists.iter().find(|l| l.id == s.from))?;
    let items = shared.items.borrow();
    let others: Vec<&Item> = items.iter().filter(|i| i.list == list.id && i.item != s.item).collect();
    let boxes: Vec<Bounds<Pixels>> = others.iter().map(|i| i.at).collect();
    let into = others.iter().find(|i| list.nest && middle(i.at, list.axis, s.at)).map(|i| i.item.clone());
    Some(Drop { list: list.id.clone(), index: place(&boxes, list.axis, s.at), into })
}

/// Whether a point is in the middle half of an item's box, the way its list goes.
fn middle(b: Bounds<Pixels>, axis: Axis, at: Point<Pixels>) -> bool {
    let half = |at: Pixels, from: Pixels, size: Pixels| at >= from + size * 0.25 && at <= from + size * 0.75;
    b.contains(&at) && if axis == Axis::Down { half(at.y, b.origin.y, b.size.height) } else { half(at.x, b.origin.x, b.size.width) }
}

/// How many of a list's boxes come before a point.
pub fn place(boxes: &[Bounds<Pixels>], axis: Axis, at: Point<Pixels>) -> usize {
    boxes
        .iter()
        .take_while(|b| {
            let c = b.center();
            match axis {
                Axis::Down => c.y < at.y,
                Axis::Across => c.x < at.x,
                // Lines of them: a line above comes before, and what's left of it on its own line.
                Axis::Both => b.bottom() < at.y || (b.origin.y <= at.y && c.x < at.x),
            }
        })
        .count()
}

/// The item being moved, following the pointer.
pub fn ghost(root: &View, p: &Pen, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let s = p.shared.sorting.borrow().clone().filter(|s| s.going)?;
    let v = keys::find(root, &s.view)?;
    let mut pen = p.clone();
    pen.ghost = true;
    let drawn = draw::view(v, &pen, window, cx);
    let at = s.was.origin + (s.at - s.start);
    let shadow = gpui::BoxShadow { color: gpui::black().opacity(0.18), offset: point(px(0.), px(2.)), blur_radius: px(8.), spread_radius: px(0.), inset: false };
    Some(
        // Seen through: where it would land is under it.
        deferred(anchored().position(at).child(div().w(s.was.size.width).min_h(s.was.size.height).bg(p.look.bg.opacity(0.7)).text_color(p.look.ink).border_1().border_color(p.look.line1).shadow(vec![shadow]).flex().flex_col().child(drawn)))
            .with_priority(3)
            .into_any_element(),
    )
}

/// What's drawn over the widget while something's held: where an item would drop, or the rectangle.
pub fn paint_held(shared: &Shared, l: &Look, window: &mut Window) {
    if let Some(s) = shared.sorting.borrow().as_ref().filter(|s| s.going)
        && let Some(to) = &s.over
    {
        // In an item: that line is lit. Between two: the line between them.
        if let Some(into) = &to.into {
            let at = shared.items.borrow().iter().find(|i| i.list == to.list && i.item == *into).map(|i| i.at);
            if let Some(at) = at {
                window.paint_quad(gpui::fill(at, l.ink.opacity(0.1)));
                window.paint_quad(gpui::outline(at, l.ink, gpui::BorderStyle::Solid));
            }
        } else if let Some(line) = drop_line(shared, &to.list, to.index, s) {
            window.paint_quad(gpui::fill(line, l.ink));
        }
    }
    if let Some(r) = shared.lasso.borrow().as_ref().filter(|r| r.going) {
        let b = between(r.start, r.at);
        let ink: Hsla = l.ink;
        window.paint_quad(gpui::fill(b, ink.opacity(0.08)));
        window.paint_quad(gpui::outline(b, ink.opacity(0.5), gpui::BorderStyle::Solid));
    }
}

/// The 2 px line between the two items a dropped one would land between.
fn drop_line(shared: &Shared, list: &str, index: usize, s: &Sorting) -> Option<Bounds<Pixels>> {
    let lists = shared.lists.borrow();
    let l = lists.iter().find(|l| l.id == list)?;
    let items = shared.items.borrow();
    let boxes: Vec<Bounds<Pixels>> = items.iter().filter(|i| i.list == list && i.item != s.item).map(|i| i.at).collect();
    let (before, after) = (index.checked_sub(1).and_then(|i| boxes.get(i)), boxes.get(index));
    let two = px(2.);
    Some(if l.axis == Axis::Down {
        let y = match (before, after) {
            (_, Some(a)) => a.origin.y,
            (Some(b), None) => b.bottom(),
            (None, None) => l.at.origin.y,
        };
        Bounds::new(point(l.at.origin.x, y - px(1.)), size(l.at.size.width, two))
    } else {
        let (x, b) = match (before, after) {
            (_, Some(a)) => (a.origin.x, *a),
            (Some(b), None) => (b.right(), *b),
            (None, None) => (l.at.origin.x, l.at),
        };
        Bounds::new(point(x - px(1.), b.origin.y), size(two, b.size.height))
    })
}

/// Near a scroll's edge with something held, it scrolls that way, faster the nearer: whether any did.
pub fn autoscroll(shared: &Shared) -> bool {
    let at = shared.sorting.borrow().as_ref().filter(|s| s.going).map(|s| s.at).or_else(|| shared.lasso.borrow().as_ref().filter(|l| l.going).map(|l| l.at));
    let Some(at) = at else { return false };
    let mut any = false;
    for s in shared.scrolls.borrow().values() {
        let (b, most) = (s.bounds(), s.max_offset());
        if !b.contains(&at) {
            continue;
        }
        let was = s.offset();
        let step = |at: Pixels, lo: Pixels, hi: Pixels| pace(f32::from(at - lo), f32::from(hi - at));
        let to = point((was.x - px(step(at.x, b.origin.x, b.right()))).clamp(-most.x, px(0.)), (was.y - px(step(at.y, b.origin.y, b.bottom()))).clamp(-most.y, px(0.)));
        if to != was {
            s.set_offset(to);
            any = true;
        }
    }
    any
}

/// Pixels a frame, by how far in from each edge it is: 48 in, none; at the edge, 18.
pub fn pace(before: f32, after: f32) -> f32 {
    let near = |d: f32| ((48. - d.max(0.)) / 48.).max(0.) * 18.;
    near(after) - near(before)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(x: f32, y: f32, w: f32, h: f32) -> Bounds<Pixels> {
        Bounds::new(point(px(x), px(y)), size(px(w), px(h)))
    }

    #[test]
    fn an_item_lands_past_the_ones_whose_middle_its_passed() {
        let down = [at(0., 0., 100., 20.), at(0., 20., 100., 20.), at(0., 40., 100., 20.)];
        assert_eq!(place(&down, Axis::Down, point(px(5.), px(5.))), 0);
        assert_eq!(place(&down, Axis::Down, point(px(5.), px(31.))), 2);
        assert_eq!(place(&down, Axis::Down, point(px(5.), px(90.))), 3);
        let lines = [at(0., 0., 50., 20.), at(50., 0., 50., 20.), at(0., 20., 50., 20.)];
        assert_eq!(place(&lines, Axis::Both, point(px(60.), px(10.))), 1);
        assert_eq!(place(&lines, Axis::Both, point(px(40.), px(30.))), 3);
    }

    #[test]
    fn an_item_goes_in_another_by_its_middle_half() {
        let line = at(0., 20., 100., 20.);
        assert!(middle(line, Axis::Down, point(px(5.), px(30.))));
        assert!(!middle(line, Axis::Down, point(px(5.), px(23.))));
        assert!(!middle(line, Axis::Across, point(px(5.), px(30.))));
        assert!(!middle(line, Axis::Down, point(px(120.), px(30.))));
    }

    #[test]
    fn files_are_taken_as_html_takes_them() {
        assert!(accepts("", "a.txt", "text/plain"));
        assert!(accepts(".pdf,image/*", "Scan.PDF", "application/pdf"));
        assert!(accepts(".pdf,image/*", "a.png", "image/png"));
        assert!(!accepts(".pdf,image/*", "a.txt", "text/plain"));
    }

    #[test]
    fn a_scroll_moves_only_near_its_edges() {
        assert_eq!(pace(100., 100.), 0.);
        assert!(pace(100., 4.) > 10.);
        assert!(pace(4., 100.) < -10.);
    }
}
