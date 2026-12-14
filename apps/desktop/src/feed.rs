//! A task's page's right side: its feed of updates, newest at the top, as it posts them (the
//! core's `thread.posted`, the page's first transcript page and live). Each is its time and its
//! line, then what shows it at the feed's whole width: pictures edge to edge, a click opening them
//! full screen (`attached.rs`), a slider for a sequence, videos and models, or a widget as a chat
//! draws it. None while the task's updates are off or it has posted none, or under 1000 px: the
//! transcript keeps the whole width.

use std::collections::HashMap;

use gpui::{AnyElement, Context, Entity, IntoElement, ParentElement, Render, ScrollHandle, Styled, Window, div, prelude::*, px};

use crate::brain::Post;
use switch_ui::look::{Look, u};
use crate::model::model;
use crate::widgets::chat_widget::ChatWidget;

pub struct Feed {
    thread: String,
    /// Each update's widget, made once.
    widgets: HashMap<u64, Entity<ChatWidget>>,
    scroll: ScrollHandle,
}

impl Feed {
    pub fn new(thread: String, cx: &mut Context<Self>) -> Self {
        cx.observe(&model(cx), |_, _, cx| cx.notify()).detach();
        cx.observe(&crate::pictures::Pictures::entity(cx), |_, _, cx| cx.notify()).detach();
        Feed { thread, widgets: HashMap::new(), scroll: ScrollHandle::new() }
    }

    fn post(&mut self, p: &Post, width: gpui::Pixels, l: &Look, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let key = format!("feed-{}-{}", self.thread, p.seq);
        let shows = !p.attachments.is_empty() || p.widget.is_some();
        let widget = p.widget.clone().map(|w| self.widgets.entry(p.seq).or_insert_with(|| cx.new(|cx| ChatWidget::new(w, p.seq, cx))).clone());
        div()
            .flex()
            .flex_col()
            .w_full()
            .border_b(px(l.w1))
            .border_color(l.line1)
            .child(
                // The time on the line's first row, however many it takes.
                div()
                    .flex()
                    .items_start()
                    .gap(u(16.))
                    .px(u(12.))
                    .pt(u(10.))
                    .pb(u(if shows { 10. } else { 12. }))
                    .child(div().flex_1().min_w_0().text_size(u(14.)).line_height(u(19.)).text_color(l.ink).child(p.text.clone()))
                    .child(div().flex_none().pt(px(1.5)).text_size(u(12.)).line_height(u(16.)).font_features(crate::chat_marks::tabular()).text_color(l.ink3).child(crate::time::time_of(p.time))),
            )
            .when(!p.attachments.is_empty(), |d| d.child(crate::attached::feed(&p.attachments, p.slider, width, &key, &self.scroll, l, window, cx)))
            .children(widget)
            .into_any_element()
    }
}

impl Render for Feed {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let l = Look::get(cx);
        let width = window.viewport_size().width;
        let m = model(cx).read(cx);
        let on = m.brain.threads.get(&self.thread).is_some_and(|t| t.updates);
        let posts: Vec<Post> = if on { m.brain.transcripts.get(&self.thread).map(|t| t.posts.clone()).unwrap_or_default() } else { vec![] };
        if posts.is_empty() || width < l.z(crate::app::WIDE) {
            return div().into_any_element();
        }
        let w = (width * 0.38).max(l.z(320.)).min(l.z(560.));
        // Newest first; each day named once, over its posts.
        let mut rows: Vec<AnyElement> = vec![];
        let mut last: Option<Option<String>> = None;
        let older = posts.iter().any(|p| crate::time::feed_day_of(p.time).is_some());
        for p in &posts {
            let day = crate::time::feed_day_of(p.time);
            if last.as_ref() != Some(&day) {
                // Today named too when an older day is here.
                if let Some(d) = day.clone().or_else(|| older.then(|| "Today".to_string())).as_ref() {
                    rows.push(
                        div()
                            .w_full()
                            .px(u(12.))
                            .pt(u(12.))
                            .pb(u(4.))
                            .border_b(px(l.w1))
                            .border_color(l.line1)
                            .text_size(u(11.))
                            .line_height(u(14.))
                            .text_color(l.ink3)
                            .child(d.clone())
                            .into_any_element(),
                    );
                }
                last = Some(day);
            }
            rows.push(self.post(p, w, &l, window, cx));
        }
        let body = div().flex().flex_col().w_full().children(rows);
        div()
            .flex()
            .flex_col()
            .flex_none()
            .w(w)
            .h_full()
            .border_l(px(l.w1))
            .border_color(l.line1)
            .child(switch_ui::kit::scroll_quiet(gpui::ElementId::Name(format!("feed-{}", self.thread).into()), Some("Updates"), body, window, cx))
            .into_any_element()
    }
}
