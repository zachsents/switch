//! A task's page's right side (the core's `/happening/<thread>`): what it's doing now, in the few
//! words the light model made of its latest steps, the pictures it picked from the files they touched,
//! one under another at its width with their captions, and the model (`attached.rs`), the figures the work turned on, and its
//! commits, pull requests and deploys, each a line that opens its link. Asked for while the page
//! is drawn, again once newer steps are in, at most once a GAP; the last answer is kept, so the
//! page opens on it. Under 1000 px it folds away, as a space's widgets do.

use std::time::{Duration, Instant};

use gpui::{AnyElement, Context, InteractiveElement, IntoElement, ParentElement, Render, ScrollHandle, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::*, px};
use serde_json::Value;

use crate::brain::Attachment;
use crate::gallery::Mode;
use crate::json;
use crate::look::{Look, MONO, u};
use crate::model::model;
use crate::nav::Beat;
use crate::net::Net;

/// Least time between two asks, as the core's.
const GAP: Duration = Duration::from_secs(20);

#[derive(Clone)]
struct Mark {
    kind: String,
    label: String,
    state: String,
    url: Option<String>,
}

#[derive(Clone)]
struct Said {
    /// The last entry it read.
    seq: u64,
    now: String,
    lines: Vec<String>,
    /// Each with its caption, when it has one.
    files: Vec<(Attachment, String)>,
    figures: Vec<(String, String)>,
    marks: Vec<Mark>,
}

impl Said {
    fn of(v: &Value) -> Said {
        Said {
            seq: json::gu(v, "seq"),
            now: json::gs(v, "now"),
            lines: json::list(json::get(v, "lines")).iter().map(json::s).filter(|s| !s.is_empty()).collect(),
            files: json::list(json::get(v, "files"))
                .iter()
                .map(|f| (Attachment { blob: json::gs(f, "blob"), name: json::gs(f, "name"), kind: json::gs(f, "type"), size: json::gn(f, "size") }, json::gs(f, "caption")))
                .filter(|(a, _)| !a.blob.is_empty())
                .collect(),
            figures: json::list(json::get(v, "figures")).iter().map(|f| (json::gs(f, "label"), json::gs(f, "value"))).collect(),
            marks: json::list(json::get(v, "marks"))
                .iter()
                .map(|m| Mark { kind: json::gs(m, "kind"), label: json::gs(m, "label"), state: json::gs(m, "state"), url: json::opt(m, "url") })
                .collect(),
        }
    }

    fn empty(&self) -> bool {
        self.now.is_empty() && self.lines.is_empty() && self.files.is_empty() && self.figures.is_empty() && self.marks.is_empty()
    }
}

pub struct Happening {
    thread: String,
    said: Option<Said>,
    asking: bool,
    /// The last ask failed: with nothing said yet, the page keeps its whole width until one answers.
    failed: bool,
    asked: Option<Instant>,
    /// A look again is set for when the gap is over.
    waking: bool,
    scroll: ScrollHandle,
}

impl Happening {
    pub fn new(thread: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&model(cx), |_, _, cx| cx.notify()).detach();
        cx.observe(&crate::pictures::Pictures::entity(cx), |_, _, cx| cx.notify()).detach();
        // The spinner turns while the first answer comes.
        cx.observe(&Beat::entity(cx), |this: &mut Happening, _, cx| {
            if this.said.is_none() {
                cx.notify();
            }
        })
        .detach();
        Happening { thread, said: None, asking: false, failed: false, asked: None, waking: false, scroll: ScrollHandle::new() }
    }

    /// The thread's latest entry here: its transcript's, or its running turn's.
    fn latest(&self, cx: &Context<Self>) -> u64 {
        let m = model(cx).read(cx);
        let paged = m.brain.transcripts.get(&self.thread).and_then(|t| t.items.last()).map(|i| i.seq).unwrap_or(0);
        let live = m.brain.threads.get(&self.thread).and_then(|t| t.items.last()).map(|i| i.seq).unwrap_or(0);
        paged.max(live)
    }

    /// Asks the core when there's newer than what it said, once the gap since the last ask is over.
    fn want(&mut self, cx: &mut Context<Self>) {
        let latest = self.latest(cx);
        if latest == 0 || self.asking || self.said.as_ref().is_some_and(|s| s.seq >= latest) {
            return;
        }
        let wait = self.asked.map(|at| GAP.saturating_sub(at.elapsed())).unwrap_or_default();
        if !wait.is_zero() {
            if !self.waking {
                self.waking = true;
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(wait).await;
                    this.update(cx, |h, cx| {
                        h.waking = false;
                        cx.notify();
                    })
                    .ok();
                })
                .detach();
            }
            return;
        }
        self.asking = true;
        self.asked = Some(Instant::now());
        let job = cx.global::<Net>().get(format!("/happening/{}", crate::mutations::urlencode(&self.thread)));
        cx.spawn(async move |this, cx| {
            let got = job.await.ok().and_then(Result::ok).filter(|a| a.ok()).map(|a| Said::of(&a.json()));
            this.update(cx, |h, cx| {
                h.asking = false;
                h.failed = got.is_none();
                // One that failed keeps what it had, and is asked again after the gap.
                if let Some(s) = got {
                    h.said = Some(s);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn head(s: &Said, l: &Look) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .gap(u(4.))
            .px(u(12.))
            .pt(u(12.))
            .pb(u(12.))
            .when(!s.now.is_empty(), |d| d.child(div().text_size(u(15.)).line_height(u(20.)).font_weight(gpui::FontWeight::SEMIBOLD).text_color(l.ink).child(s.now.clone())))
            .children(s.lines.iter().map(|line| div().text_size(u(13.)).line_height(u(18.)).text_color(l.ink2).child(line.clone())))
            .into_any_element()
    }

    /// The figures side by side, a hairline between: each its value over its label.
    fn figures(s: &Said, l: &Look) -> AnyElement {
        div()
            .flex()
            .w_full()
            .border_t(px(l.w2))
            .border_b(px(l.w2))
            .border_color(l.line2)
            .children(s.figures.iter().enumerate().map(|(i, (label, value))| {
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .gap(u(2.))
                    .px(u(12.))
                    .py(u(8.))
                    .when(i > 0, |d| d.border_l(px(l.w2)).border_color(l.line2))
                    .child(div().truncate().text_size(u(17.)).line_height(u(22.)).font_features(crate::chat_marks::tabular()).text_color(l.ink).child(value.clone()))
                    .child(div().truncate().text_size(u(11.)).line_height(u(14.)).text_color(l.ink2).child(label.clone()))
            }))
            .into_any_element()
    }

    /// Commits, pull requests and deploys: a line each, its state at the end, one that failed with
    /// the red triangle; one with a link opens it.
    fn marks(&self, s: &Said, l: &Look) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .w_full()
            .border_t(px(l.w2))
            .border_color(l.line2)
            .children(s.marks.iter().enumerate().map(|(i, m)| {
                let kind = match m.kind.as_str() {
                    "pr" => "PR",
                    "commit" => "Commit",
                    _ => "Deploy",
                };
                let failed = ["failed", "red", "rolled back", "error"].contains(&m.state.to_lowercase().as_str());
                let url = m.url.clone();
                div()
                    .id(SharedString::from(format!("happening-{}-mark-{i}", self.thread)))
                    .flex()
                    .items_center()
                    .gap(u(8.))
                    .h(u(24.))
                    .px(u(12.))
                    .border_b(px(l.w2))
                    .border_color(l.line2)
                    .text_size(u(12.))
                    .line_height(u(16.))
                    .when_some(url, |d, url| d.cursor_pointer().hover(|s| s.bg(l.hover)).on_click(move |_, _, cx| cx.open_url(&url)))
                    .child(div().flex_none().text_color(l.ink3).child(kind))
                    .child(div().flex_1().min_w_0().truncate().text_color(l.ink).when(m.kind == "commit", |d| d.font_family(MONO)).child(m.label.clone()))
                    .when(failed, |d| d.child(crate::marks::warn(px(12.), l)))
                    .child(div().flex_none().text_color(l.ink3).child(m.state.clone()))
            }))
            .into_any_element()
    }
}

impl Render for Happening {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        let width = window.viewport_size().width;
        if width < l.z(crate::app::WIDE) {
            return div().into_any_element();
        }
        self.want(cx);
        // Nothing to say (no steps yet): the page keeps its whole width.
        if self.said.as_ref().is_some_and(Said::empty) || (self.said.is_none() && self.failed) {
            return div().into_any_element();
        }
        let w = (width * 0.38).max(l.z(320.)).min(l.z(560.));
        let body: AnyElement = match self.said.clone() {
            // The first answer coming: the grey spinner where its words will be.
            None => div().px(u(12.)).pt(u(16.)).child(crate::chat_marks::spin12(&l, Beat::step(cx))).into_any_element(),
            Some(s) => {
                // Its pictures one under another at the panel's width, the model after them.
                let key = format!("happening-{}", self.thread);
                let image = |a: &Attachment| crate::attached::kind_of(&a.kind, &a.name) == crate::attached::FileKind::Image;
                let rest: Vec<Attachment> = s.files.iter().map(|(a, _)| a.clone()).filter(|a| !image(a)).collect();
                let pictures = s.files.iter().any(|(a, _)| image(a)).then(|| div().px(u(12.)).pb(u(12.)).when(!s.figures.is_empty(), |d| d.pt(u(12.))).child(crate::attached::column(&s.files, &key, &l, window, cx)));
                let others = (!rest.is_empty()).then(|| div().px(u(12.)).pb(u(12.)).when(!s.figures.is_empty() && pictures.is_none(), |d| d.pt(u(12.))).child(crate::attached::attached(&rest, Mode::Strip, false, false, &key, &self.scroll, None, &l, window, cx)));
                div()
                    .flex()
                    .flex_col()
                    .w_full()
                    .child(Self::head(&s, &l))
                    // The figures first, a glance; the pictures under them take the height.
                    .when(!s.figures.is_empty(), |d| d.child(Self::figures(&s, &l)))
                    .children(pictures)
                    .children(others)
                    .when(!s.marks.is_empty(), |d| d.child(self.marks(&s, &l)))
                    .into_any_element()
            }
        };
        div()
            .flex()
            .flex_col()
            .flex_none()
            .w(w)
            .h_full()
            .border_l(px(l.w1))
            .border_color(l.line1)
            .child(crate::kit::pane_scroll(gpui::ElementId::Name(format!("happening-{}", self.thread).into()), Some("What's happening"), body, window, cx))
            .into_any_element()
    }
}
