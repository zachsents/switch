//! The house's Feed (the desktop's `widgets/feed.tsx`): a live picture, such as a camera's, a frame
//! from the extension's `action` with `args` every `every` ms (at least 250), edge to edge at `ratio`
//! (16 / 9 unless it says). The core answers the picture itself (`?as=picture`), and nothing (204)
//! when it's the frame this one has (`have`, the core's name for it: when it was taken, `X-Picture-At`).
//! Only a live frame is painted, so it needs no mark saying so: none older than ten seconds, none
//! while the source fails, whose words show in its place. Each feed's last frame is kept in memory,
//! so a feed shown again within ten seconds paints it on its first frame, then the live one as it
//! comes.
//!
//! A frame is decoded here, off the main thread, and drawn as the picture it decoded to; the one it
//! replaces is taken out of every window's atlas. gpui keeps whatever it decodes for an `Image`,
//! and its texture, for as long as the app runs: a camera drawn that way kept every frame it was
//! ever sent, gigabytes an hour.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use futures::future::{Either, select};

use gpui::{AnyElement, App, Context, ImageSource, IntoElement, ObjectFit, ParentElement, RenderImage, Styled, StyledImage, Window, div, img};
use serde_json::{Map, Value};

use switch_ui::look::{Look, u};
use crate::net::Net;
use crate::time::now_ms;
use crate::widgets::at::At;
use crate::widgets::house::record;
use crate::widgets::render::Ctx;

/// A frame older than this is no longer live: the picture shows nothing rather than it.
const LIVE_MS: f64 = 10_000.;
/// The size a frame is decoded to, in pixels on its longest side: a widget's width on a Retina
/// screen.
const DECODED: u32 = 1280;

#[derive(Clone)]
pub struct Frame {
    image: Arc<RenderImage>,
    /// Its own size, as it came: it's drawn from fewer pixels.
    own: (f32, f32),
    /// When it was taken; when it was last said to be the one, for a source that doesn't say.
    at: f64,
    timed: bool,
    tag: String,
}

base::kept_local! {
    /// Each feed's last frame, in memory only: the one place a frame is held from one draw to the
    /// next, so a frame no longer here is drawn nowhere and its texture can go.
    static LAST: RefCell<HashMap<String, Frame>> = RefCell::new(HashMap::new());
}

fn live(at: f64) -> bool {
    now_ms() - at <= LIVE_MS
}

pub struct Feeding {
    key: String,
    error: Option<String>,
    /// How often, ms, as it's asked now, and what's told when that changes.
    every: Rc<Cell<f64>>,
    changed: UnboundedSender<()>,
    /// The size of the last frame it had, which it keeps the shape of while there's none.
    own: Option<(f32, f32)>,
}

/// What a feed shows: its live frame, or what went wrong in its place, and how big its frames are.
#[derive(Default)]
pub struct Now {
    pub frame: Option<Frame>,
    pub error: Option<String>,
    pub own: Option<(f32, f32)>,
}

/// The feed's last frame, kept or let go; one let go leaves every window's atlas.
fn keep(key: &str, frame: Option<Frame>, cx: &mut App) {
    let old = LAST.with(|m| {
        let mut m = m.borrow_mut();
        match frame {
            Some(f) => m.insert(key.to_string(), f),
            None => m.remove(key),
        }
    });
    let shown = LAST.with(|m| m.borrow().get(key).map(|f| f.image.id));
    if let Some(old) = old.filter(|o| Some(o.image.id) != shown) {
        cx.drop_image(old.image, None);
    }
}

/// A frame as it's drawn, and how big it is itself.
fn decoded(bytes: &[u8]) -> Option<(Arc<RenderImage>, (f32, f32))> {
    let image = crate::pictures::still(bytes, DECODED)?;
    let own = crate::pictures::own_size(bytes).unwrap_or_else(|| {
        let s = image.size(0);
        (s.width.0 as u32, s.height.0 as u32)
    });
    Some((image, (own.0.max(1) as f32, own.1.max(1) as f32)))
}

/// Waits until `every` ms have gone by, as long as that is by then: false when no one asks any more.
async fn pause(every: &Cell<f64>, changed: &mut UnboundedReceiver<()>, timer: gpui::BackgroundExecutor) -> bool {
    let from = Instant::now();
    loop {
        let left = every.get() - from.elapsed().as_secs_f64() * 1e3;
        if left <= 0. {
            return true;
        }
        match select(timer.timer(Duration::from_secs_f64(left / 1e3)), changed.next()).await {
            Either::Left(_) => return true,
            Either::Right((None, _)) => return false,
            Either::Right((Some(()), _)) => {}
        }
    }
}

/// The feed's frame now; none when there's no live one.
async fn frame_now(net: Net, decoder: gpui::BackgroundExecutor, app: String, tool: String, args: Map<String, Value>, held: Option<Frame>) -> Result<Option<Frame>, String> {
    let mut route = format!("/widgets/{app}/{tool}?as=picture");
    if let Some(h) = &held {
        route.push_str(&format!("&have={}", crate::widgets::host::urlencode(&h.tag)));
    }
    let answer = net.http("POST", route, Some(Value::Object(args).to_string().into_bytes())).await.map_err(|_| "Can't reach the core".to_string())??;
    if answer.status >= 300 {
        let said = String::from_utf8_lossy(&answer.body).trim().to_string();
        return Err(if said.is_empty() { "Didn't go through".into() } else { said });
    }
    if answer.status == 204 {
        // The same one still: as live as when it was taken, or as this answer when that isn't said.
        return Ok(held.map(|h| if h.timed { h } else { Frame { at: now_ms(), ..h } }).filter(|h| live(h.at)));
    }
    let Some(tag) = answer.headers.get("x-picture-at").cloned() else { return Ok(None) };
    let said: f64 = tag.parse().unwrap_or(0.);
    let timed = said.is_finite() && said > 0.;
    let at = if timed { said } else { now_ms() };
    if answer.body.is_empty() || !live(at) {
        return Ok(None);
    }
    let body = answer.body;
    let Some((image, own)) = decoder.spawn(async move { decoded(&body) }).await else { return Ok(None) };
    Ok(Some(Frame { image, own, at, timed, tag }))
}

/// Where a feed's frames come from: an extension's tool, what it's given, and how often, ms.
#[derive(Clone)]
pub struct From {
    pub app: String,
    pub tool: String,
    pub args: Map<String, Value>,
    pub every: f64,
}

fn from(c: &Value, ctx: &Ctx) -> From {
    From {
        app: ctx.app().to_string(),
        tool: c.get("action").and_then(Value::as_str).unwrap_or_default().to_string(),
        args: record(&ctx.scope.prop(c, "args")),
        every: c.get("every").and_then(Value::as_f64).unwrap_or(1000.),
    }
}

/// A feed's frames, asked for from when it's first drawn (or first looked at to see whether its cell
/// has anything to show) for as long as it's there.
fn feeding(from: &From, here: &At, window: &mut Window, cx: &mut App) -> gpui::Entity<Feeding> {
    let From { app, tool, args, every } = from.clone();
    let every = every.max(250.);
    let key = format!("{app}/{tool}/{}", Value::Object(args.clone()));
    let feeding = here.state(&format!("feed:{key}"), window, cx, move |_, cx: &mut Context<Feeding>| {
        let net = cx.global::<Net>().clone();
        let decoder = cx.background_executor().clone();
        let held_key = key.clone();
        let (changed, mut heard) = unbounded();
        let own = LAST.with(|m| m.borrow().get(&key).map(|f| f.own));
        let every = Rc::new(Cell::new(every));
        let every2 = every.clone();
        cx.spawn(async move |this, cx| {
            loop {
                let held = LAST.with(|m| m.borrow().get(&key).cloned());
                let got = frame_now(net.clone(), decoder.clone(), app.clone(), tool.clone(), args.clone(), held).await;
                let alive = this.update(cx, |me, cx| {
                    match got {
                        Ok(f) => {
                            me.own = f.as_ref().map(|f| f.own).or(me.own);
                            keep(&key, f, cx);
                            me.error = None;
                        }
                        Err(e) => me.error = Some(e),
                    }
                    cx.notify();
                });
                if alive.is_err() || !pause(&every2, &mut heard, cx.background_executor().clone()).await {
                    break;
                }
            }
        })
        .detach();
        Feeding { key: held_key, error: None, every, changed, own }
    });
    let f = feeding.read(cx);
    if f.every.replace(every) != every {
        let _ = f.changed.unbounded_send(());
    }
    feeding
}

pub fn now(from: &From, here: &At, window: &mut Window, cx: &mut App) -> Now {
    #[cfg(feature = "shot")]
    if let Some(f) = still() {
        return Now { own: Some(f.own), frame: Some(f), error: None };
    }
    let state = feeding(from, here, window, cx);
    let s = state.read(cx);
    let frame = LAST.with(|m| m.borrow().get(&s.key).cloned()).filter(|f| live(f.at) && s.error.is_none());
    Now { frame, error: s.error.clone(), own: s.own }
}

/// A picture in every feed's place (`$SWITCH_GPUI_FEED`, its file), for the gallery's shots.
#[cfg(feature = "shot")]
fn still() -> Option<Frame> {
    base::kept_local! {
        static STILL: std::cell::OnceCell<Option<Frame>> = Default::default();
    }
    STILL.with(|s| {
        s.get_or_init(|| {
            let bytes = std::fs::read(std::env::var("SWITCH_GPUI_FEED").ok()?).ok()?;
            let (image, own) = decoded(&bytes)?;
            Some(Frame { image, own, at: f64::INFINITY, timed: true, tag: String::new() })
        })
        .clone()
    })
}

/// Whether it has anything to show: a live frame, or what went wrong.
pub fn shows(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> bool {
    let Now { frame, error, .. } = now(&from(c, ctx), &ctx.at(c), window, cx);
    frame.is_some() || error.is_some()
}

pub fn feed(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let ratio = c.get("ratio").and_then(Value::as_f64).unwrap_or(16. / 9.) as f32;
    let Now { frame, error, .. } = now(&from(c, ctx), &ctx.at(c), window, cx);
    framed(frame, error, ratio, ObjectFit::Cover, &ctx.look).into_any_element()
}

/// A frame edge to edge at `ratio` (`fit`: cut to it, or already its shape), or what went wrong in its place.
pub fn framed(frame: Option<Frame>, error: Option<String>, ratio: f32, fit: ObjectFit, l: &Look) -> gpui::Div {
    let mut d = div().relative().w_full().overflow_hidden().bg(l.black);
    d.style().aspect_ratio = Some(ratio);
    d.children(frame.map(|f| img(ImageSource::Render(f.image)).absolute().top_0().left_0().size_full().object_fit(fit)))
        .children(error.map(|e| {
            div().absolute().top_0().left_0().size_full().flex().items_center().justify_center().px(u(8.)).text_size(u(12.)).line_height(u(16.)).text_color(l.white).child(e)
        }))
}
