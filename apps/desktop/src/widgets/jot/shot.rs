//! Pictures of widgets from files, with no core: `$SWITCH_GPUI_PAIRS`, a folder of `<name>.old.json`
//! (a widget's messages as they are today) and `<name>.new.json` (the same widget's in Jot), each drawn
//! at every `$SWITCH_GPUI_WIDTHS` ("260,400,700"), light and dark, into `$SWITCH_GPUI_SHOT` as
//! `<name>.<old|new>.<width>.<light|dark>.png`, cut to what the widget takes. `$SWITCH_GPUI_ONLY` is
//! the names to draw (their beginnings, comma between), `$SWITCH_GPUI_SIDES` `old`, `new` or both, and
//! `$SWITCH_GPUI_TEXT` how much larger the text is ("1.3").

use std::cell::Cell;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, Bounds, Context, IntoElement, ParentElement, Render, Styled, Window, WindowBounds, WindowOptions, canvas, div, prelude::FluentBuilder, px, size,
};
use serde_json::Value;

use crate::widgets::host::Host;
use crate::widgets::render::{self, Ctx};
use switch_ui::look::{Look, SANS};

/// One picture's widget.
#[derive(Clone)]
struct Case {
    name: String,
    side: &'static str,
    file: PathBuf,
}

struct Board {
    case: Option<Case>,
    width: f32,
    /// What it took, as last laid out.
    high: Rc<Cell<f32>>,
}

impl Render for Board {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::webview::start_frame(window, cx);
        window.set_rem_size(px(16. * text_size()));
        let l = Look::get(cx);
        let drawn = self.case.clone().map(|c| draw(&c, l, window, cx));
        let high = self.high.clone();
        div().size_full().bg(l.bg).text_color(l.ink).font_family(SANS).flex().flex_col().items_start().when_some(drawn, |d, drawn| {
            d.child(
                div().relative().flex_none().w(px(self.width)).child(drawn).child(canvas(move |b, _, _| high.set(f32::from(b.size.height)), |_, _, _, _| {}).absolute().top_0().left_0().size_full()),
            )
        })
    }
}

fn text_size() -> f32 {
    std::env::var("SWITCH_GPUI_TEXT").ok().and_then(|t| t.parse().ok()).unwrap_or(1.)
}

fn draw(c: &Case, l: Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let messages = std::fs::read(&c.file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_array().cloned()).unwrap_or_default();
    // Under its app's name, as the core's are.
    let key = format!("{}#{}", c.name.replacen("__", "/", 1), c.side);
    let host = Host::entity(cx);
    let surface = host.update(cx, |h, _| h.surface(&key).unwrap_or_else(|| h.hold(&key, &messages)));
    render::surface(&Ctx::new(&key, surface, l), window, cx)
}

fn cases(dir: &str) -> Vec<Case> {
    let only: Vec<String> = std::env::var("SWITCH_GPUI_ONLY").unwrap_or_default().split(',').filter(|s| !s.is_empty()).map(str::to_string).collect();
    let sides = std::env::var("SWITCH_GPUI_SIDES").unwrap_or_else(|_| "old,new".into());
    let mut out: Vec<Case> = std::fs::read_dir(dir)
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
            (sides.split(',').any(|s| s == side) && (only.is_empty() || only.iter().any(|o| name.starts_with(o.as_str())))).then(|| Case { name: name.into(), side, file: file.clone() })
        })
        .collect();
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
    let (Ok(dir), Ok(out)) = (std::env::var("SWITCH_GPUI_PAIRS"), std::env::var("SWITCH_GPUI_SHOT")) else { return false };
    let widths: Vec<f32> = std::env::var("SWITCH_GPUI_WIDTHS").unwrap_or_else(|_| "260,400,700".into()).split(',').filter_map(|w| w.trim().parse().ok()).collect();
    let _ = std::fs::create_dir_all(&out);
    let high = Rc::new(Cell::new(0.));
    let seen = high.clone();
    let bounds = Bounds { origin: gpui::point(px(0.), px(30.)), size: size(px(760.), px(700.)) };
    let opening = cx.open_window(WindowOptions { window_bounds: Some(WindowBounds::Windowed(bounds)), titlebar: None, ..Default::default() }, move |_, cx| cx.new(|_| Board { case: None, width: 0., high: seen }));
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
        for case in cases(&dir) {
            for w in &widths {
                for dark in [false, true] {
                    let at = format!("{}.{}.{w}.{}", case.name, case.side, if dark { "dark" } else { "light" });
                    high.set(0.);
                    let _ = window.update(cx, |b: &mut Board, window, cx| {
                        let look = Look::of_side(&crate::theme::Held::theme(cx), dark);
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
                    let img = cx.update_window(window.into(), |_, window, _| (window.scale_factor(), window.viewport_size(), window.render_to_image()));
                    if let Ok((s, room, Ok(img))) = img {
                        let (cw, ch) = (((w * s) as u32).min(img.width()), ((high.get().ceil() * s) as u32).min(img.height()));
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
