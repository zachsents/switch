//! Where a part is drawn, whichever format it came in (A2UI's components, `render.rs`; Jot's tree,
//! `jot/`): its look, and the key its elements' ids and what it keeps between frames hang on. The
//! parts' drawing (`house/`, `basic/`, `charts/`) takes one, with what they show already read.

use std::time::Duration;

use gpui::{AnyElement, App, ElementId, Entity, IntoElement, SharedString, Window, px};

use switch_ui::look::Look;

#[derive(Clone)]
pub struct At {
    pub key: SharedString,
    pub look: Look,
}

/// A clock that ticks while a part is drawn with it.
pub struct Tick;

impl At {
    pub fn new(key: impl Into<SharedString>, look: Look) -> At {
        At { key: key.into(), look }
    }

    /// The same place in another look (on a picture).
    pub fn in_look(&self, look: Look) -> At {
        At { key: self.key.clone(), look }
    }

    /// A stable id for an element of this part.
    pub fn id(&self, tag: &str) -> ElementId {
        ElementId::Name(self.tag(tag))
    }

    /// The same, as words.
    pub fn tag(&self, tag: &str) -> SharedString {
        format!("{}:{tag}", self.key).into()
    }

    /// What the part keeps between frames.
    pub fn state<T: 'static>(&self, tag: &str, window: &mut Window, cx: &mut App, init: impl FnOnce(&mut Window, &mut gpui::Context<T>) -> T) -> Entity<T> {
        window.use_keyed_state(self.id(tag), cx, init)
    }

    /// The view drawing the part draws again every `ms` while it's drawn (`use-now.ts`).
    pub fn tick(&self, ms: u64, window: &mut Window, cx: &mut App) {
        self.state(&format!("tick:{ms}"), window, cx, move |_, cx| {
            cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_millis(ms)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        break;
                    }
                }
            })
            .detach();
            Tick
        });
    }

    /// The running mark at the beat's step; the surface draws again eight times a second while it runs.
    pub fn runner(&self, window: &mut Window, cx: &mut App) -> AnyElement {
        self.runner_sized(14., window, cx)
    }

    pub fn runner_sized(&self, size: f32, window: &mut Window, cx: &mut App) -> AnyElement {
        self.tick(125, window, cx);
        switch_ui::marks::runner_mark(px(size), crate::nav::Beat::step(cx), self.look.orange).into_any_element()
    }
}
