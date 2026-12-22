//! The house's Model: a 3D model in the studio (`model3d.rs`), edge to edge at the shape it takes and
//! turned by a drag. `src` is its file's address (a blob's route), `name` its file's name (its
//! format), and `material`, `color` and `layer` how it's shown (`model3d::Show`).
//!
//! With an `action` it's a part built from values: whenever the action's context, resolved from the
//! data as the controls bound to it hold it, changes, the action's tool is called with it (a quarter
//! second after the last change, one call at a time, the newest values next) and the `src` it answers
//! is written where `src` is bound, so the new model swaps in with the camera where it was. Values
//! seen before show their model at once. An answer that's a `draft` (the tool's quick look, while the
//! values move) is shown and not kept: the same values are asked for again once they've rested
//! `REST`, for the real one. Its `error`, when the build failed, is a mark in its corner.

use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use gpui::{AnyElement, App, Context, Entity, IntoElement, ParentElement, Styled, Window, div, prelude::FluentBuilder, px};
use serde_json::Value;

use crate::a2ui::{self, Pressed};
use switch_ui::look::{Look, u};
use crate::model3d::{self, ModelView, Show};
use crate::widgets::render::Ctx;

/// How long the values rest before they're built: the pointer's moves within a drag coalesce, and
/// while one build is out the newest values wait for it, so a drag rebuilds as fast as builds come.
const SETTLE: Duration = Duration::from_millis(80);

/// How long values shown as a draft rest before they're asked for again, built exactly.
const REST: Duration = Duration::from_millis(300);

/// A part's builds: whether it's been drawn, the newest values seen (and their call), the last sent,
/// and each set's model.
#[derive(Default)]
pub struct Building {
    drawn: bool,
    seen: Option<(String, Value)>,
    sent: Option<String>,
    calling: bool,
    built: HashMap<String, (String, String)>,
}

/// What the action is called with now, as text (its key among the builds), and the call.
fn asked(c: &Value, ctx: &Ctx) -> Option<(String, String, Value)> {
    match a2ui::pressed(&ctx.scope, c.get("action")?) {
        Pressed::Event { name, context } => Some((context.to_string(), name, context)),
        _ => None,
    }
}

pub fn hex(s: &str) -> Option<u32> {
    let h = s.trim().trim_start_matches('#');
    (h.len() == 6).then(|| u32::from_str_radix(h, 16).ok()).flatten()
}

pub fn model(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let s = &ctx.scope;
    let src = s.text(c, "src");
    let name = Some(s.text(c, "name")).filter(|n| !n.is_empty()).unwrap_or_else(|| "model.stl".into());
    let show = Show {
        material: Some(s.text(c, "material")).filter(|m| !m.is_empty()),
        color: hex(&s.text(c, "color")),
        layer: s.number(c, "layer").map(|v| v as f32),
        ..Show::default()
    };
    let view: Entity<ModelView> = ctx.state(c, "model", window, cx, move |_, cx| model3d::new_widget_view(show, cx));
    model3d::widget_view(&view, &src, &name, cx);
    if let Some((key, tool, context)) = asked(c, ctx) {
        let building: Entity<Building> = ctx.state(c, "building", window, cx, |_, _| Building::default());
        let boxed = |w: Option<_>| w.map(|w| Box::new(w) as Writer);
        let writers: Writers = Rc::new((boxed(ctx.writer(c, "src")), boxed(ctx.writer(c, "name")), boxed(ctx.writer(c, "error"))));
        let call = Call { app: ctx.app().to_string(), tool, writers };
        building.update(cx, |b, cx| {
            if !b.drawn {
                // Drawn as the data has it: built already.
                b.drawn = true;
                b.built.insert(key.clone(), (src.clone(), name.clone()));
                b.sent = Some(key.clone());
                b.seen = Some((key, context));
                return;
            }
            if b.seen.as_ref().is_some_and(|(k, _)| *k == key) {
                return;
            }
            // Values built before show their model now; the tool still hears them.
            if let (Some((src, name)), (Some(write_src), Some(write_name), _)) = (b.built.get(&key).cloned(), &*call.writers) {
                write_src(Value::String(src), cx);
                write_name(Value::String(name), cx);
            }
            b.seen = Some((key, context));
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(SETTLE).await;
                this.update(cx, |b, cx| b.next(call, cx)).ok();
            })
            .detach();
        });
        let calling = building.read(cx).calling;
        view.update(cx, |v, _| v.set_asked(calling));
    }
    studio(view, !s.text(c, "error").is_empty(), &l, cx)
}

/// The model in its frame, at the shape it takes, a mark in its corner when its build `failed`.
pub fn studio(view: Entity<ModelView>, failed: bool, l: &Look, cx: &App) -> AnyElement {
    let shape = view.read(cx).shape().unwrap_or(1.6).clamp(4. / 3., 2.);
    let mut frame = div().relative().w_full().overflow_hidden();
    frame.style().aspect_ratio = Some(shape);
    frame
        .child(view)
        .when(failed, |d| d.child(div().absolute().top(u(10.)).left(u(10.)).child(switch_ui::marks::stop(px(12.), l))))
        .into_any_element()
}

type Writer = Box<dyn Fn(Value, &mut App)>;
/// Where `src`, `name` and `error` are bound, written.
type Writers = Rc<(Option<Writer>, Option<Writer>, Option<Writer>)>;

/// The part's action: its extension's tool, and where what it builds is written.
#[derive(Clone)]
struct Call {
    app: String,
    tool: String,
    writers: Writers,
}

impl Building {
    /// The newest values built, unless a build is out (its answer builds them next) or they were
    /// sent already; what comes back written into the data while they're still the newest.
    fn next(&mut self, call: Call, cx: &mut Context<Self>) {
        let Some((key, context)) = self.seen.clone() else { return };
        if self.calling || self.sent.as_deref() == Some(key.as_str()) {
            return;
        }
        self.calling = true;
        self.sent = Some(key.clone());
        cx.notify();
        let job = crate::widgets::host::call_tool(&call.app, &call.tool, &context, cx);
        let asked = std::time::Instant::now();
        cx.spawn(async move |this, cx| {
            let answer = job.await.ok().and_then(Result::ok).filter(|a| a.ok());
            log::debug!("model: {} answered in {} ms", call.tool, asked.elapsed().as_millis());
            let result: Option<Value> = answer.and_then(|a| serde_json::from_slice::<Value>(&a.body).ok());
            let made = result.as_ref().and_then(|r| r.get("structuredContent")).cloned().unwrap_or(Value::Null);
            this.update(cx, |b, cx| {
                b.calling = false;
                let src = made.get("src").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string);
                let failed = result.is_none() || result.as_ref().and_then(|r| r.get("isError")).and_then(Value::as_bool).unwrap_or(false);
                let stale = made.get("stale").and_then(Value::as_bool).unwrap_or(false);
                let draft = made.get("draft").and_then(Value::as_bool).unwrap_or(false);
                let newest = b.seen.as_ref().is_some_and(|(k, _)| *k == key);
                let (write_src, write_name, write_error) = &*call.writers;
                if let Some(src) = &src {
                    let name = made.get("name").and_then(Value::as_str).unwrap_or("model.stl").to_string();
                    if !draft {
                        b.built.insert(key.clone(), (src.clone(), name.clone()));
                    }
                    if newest {
                        if let Some(w) = write_src {
                            w(Value::String(src.clone()), cx);
                        }
                        if let Some(w) = write_name {
                            w(Value::String(name), cx);
                        }
                    }
                }
                if newest && !stale && let Some(w) = write_error {
                    let error = made.get("error").and_then(Value::as_str).is_some_and(|e| !e.is_empty());
                    w(Value::String(if src.is_none() && (failed || error) { "Build failed".into() } else { String::new() }), cx);
                }
                cx.notify();
                if draft && newest && src.is_some() {
                    // Asked again once they've rested, unless newer values are sent first.
                    b.sent = None;
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(REST).await;
                        this.update(cx, |b, cx| b.next(call, cx)).ok();
                    })
                    .detach();
                } else {
                    b.next(call, cx);
                }
            })
            .ok();
        })
        .detach();
    }
}
