//! A field to type in, on the app's own: one line or a box that grows, bare in its cell or in a box of
//! its own. It holds its words while the person types; the widget's come in when its `seq` moves, or
//! while the keyboard is elsewhere.

use gpui::{AnyElement, App, Entity, FocusHandle, Focusable, InteractiveElement, IntoElement, KeyDownEvent, ParentElement, StatefulInteractiveElement, Styled, Window, div, prelude::*, px};
use serde_json::json;
use switch_ui::kit;
use switch_ui::look::{MONO, tabular, u};
use switch_view::event::Event;
use switch_view::view::*;
use ui_sdk::components::date_input::TextFieldAlign;
use ui_sdk::components::input::{Input, InputOptions, TextFieldKind, Textarea, TextareaOptions, TextareaSubmitShortcut};

use super::draw::Pen;

enum Typed {
    One(Entity<Input>),
    Many(Entity<Textarea>),
}

impl Typed {
    fn words(&self, cx: &App) -> String {
        match self {
            Typed::One(i) => i.read(cx).get_value().to_string(),
            Typed::Many(t) => t.read(cx).get_value().to_string(),
        }
    }

    fn focus(&self, cx: &App) -> FocusHandle {
        match self {
            Typed::One(i) => i.read(cx).field().read(cx).focus_handle(cx),
            Typed::Many(t) => t.read(cx).field().read(cx).focus_handle(cx),
        }
    }

    fn set(&self, words: &str, window: &mut Window, cx: &mut App) {
        let words = words.to_string();
        match self {
            Typed::One(i) => drop(i.update(cx, |i, cx| i.set_value(words, Default::default(), window, cx))),
            Typed::Many(t) => drop(t.update(cx, |t, cx| t.set_value(words, Default::default(), window, cx))),
        }
    }
}

/// A field as it's kept: its words, the `seq` they're at, and what it was made with.
struct Held {
    typed: Typed,
    seq: u32,
    /// What it last held or was told: a change that's only this is no one's typing.
    said: String,
    made: Made,
}

#[derive(Clone, PartialEq)]
struct Made {
    placeholder: String,
    kind: FieldKind,
    many: bool,
    long: bool,
    align: TextAlign,
    most: Option<u32>,
    off: bool,
    rows: u16,
}

impl Made {
    fn of(f: &Field, off: bool) -> Made {
        let many = f.long || f.lines.1 != 1 || f.lines.0 > 1;
        Made { placeholder: f.placeholder.clone(), kind: f.kind, many: many && f.kind != FieldKind::Secret, long: f.long, align: f.align, most: f.most, off, rows: f.lines.0.max(1) }
    }

    fn style(&self) -> ui_sdk::components::input::TextFieldStyle {
        let mut s = kit::field_style();
        s.text_align = match self.align {
            TextAlign::Start => None,
            TextAlign::Center => Some(TextFieldAlign::Center),
            TextAlign::End => Some(TextFieldAlign::End),
        };
        s
    }

    fn one(&self, start: &str, me: &gpui::WeakEntity<Held>, id: &str, p: &Pen) -> InputOptions {
        let kind = match self.kind {
            FieldKind::Words => TextFieldKind::Text,
            FieldKind::Email => TextFieldKind::Email,
            FieldKind::Url => TextFieldKind::Url,
            FieldKind::Tel => TextFieldKind::Tel,
            FieldKind::Search => TextFieldKind::Search,
            FieldKind::Number => TextFieldKind::Number,
            FieldKind::Secret => TextFieldKind::Password,
        };
        let changed = changed(me.clone(), id.to_string(), p.clone());
        let o = InputOptions::default().default_value(start.to_string()).placeholder(self.placeholder.clone()).kind(kind).disabled(self.off).field_style(self.style()).on_value_change(move |v, _, _, cx| changed(v, cx));
        match self.most {
            Some(n) => o.max_length(n as usize),
            None => o,
        }
    }

    fn several(&self, start: &str, me: &gpui::WeakEntity<Held>, id: &str, p: &Pen) -> TextareaOptions {
        let changed = changed(me.clone(), id.to_string(), p.clone());
        let (pen, id) = (p.clone(), id.to_string());
        let o = TextareaOptions::default()
            .default_value(start.to_string())
            .placeholder(self.placeholder.clone())
            .rows(self.rows as usize)
            .auto_resize(true)
            .disabled(self.off)
            .field_style(self.style())
            .submit_shortcut(if self.long { TextareaSubmitShortcut::ModEnter } else { TextareaSubmitShortcut::Enter })
            .on_submit(move |v, _, _, cx| pen.send(&id, Event::Commit { value: json!(v.as_ref()) }, cx))
            .on_value_change(move |v, _, _, cx| changed(v, cx));
        match self.most {
            Some(n) => o.max_length(n as usize),
            None => o,
        }
    }
}

/// Says what was typed, and nothing of what it was only told.
fn changed(me: gpui::WeakEntity<Held>, id: String, p: Pen) -> impl Fn(&str, &mut App) {
    move |v, cx| {
        let new = me.update(cx, |h, _| std::mem::replace(&mut h.said, v.to_string()) != v).unwrap_or(true);
        if new {
            p.send(&id, Event::Change { value: json!(v) }, cx);
        }
    }
}

pub fn field(v: &View, f: &Field, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = p.look;
    let made = Made::of(f, v.said.off);
    // One that becomes a box, or stops being one, is another field with the same words.
    let tag = if made.many { "field:many" } else { "field" };
    let first = made.clone();
    let mut new = false;
    let held = p.at(&v.id).state(tag, window, cx, |window, cx| {
        new = true;
        let me = cx.weak_entity();
        let typed = if first.many {
            let o = first.several(&f.value, &me, &v.id, p);
            Typed::Many(cx.new(|cx| Textarea::new(o, window, cx)))
        } else {
            let o = first.one(&f.value, &me, &v.id, p);
            Typed::One(cx.new(|cx| Input::new(o, window, cx)))
        };
        Held { typed, seq: f.seq, said: f.value.clone(), made: first }
    });
    if held.read(cx).made != made {
        let me = held.downgrade();
        let words = held.read(cx).typed.words(cx);
        match &held.read(cx).typed {
            Typed::One(i) => {
                let (i, o) = (i.clone(), made.one(&words, &me, &v.id, p));
                i.update(cx, |i, cx| i.set_options(o, window, cx));
            }
            Typed::Many(t) => {
                let (t, o) = (t.clone(), made.several(&words, &me, &v.id, p));
                t.update(cx, |t, cx| t.set_options(o, window, cx));
            }
        }
        held.update(cx, |h, _| h.made = made.clone());
    }
    let focus = held.read(cx).typed.focus(cx);
    p.shared.focus.borrow_mut().insert(v.id.clone(), focus.clone());
    let moved = held.read(cx).seq != f.seq;
    if moved || !focus.is_focused(window) {
        held.update(cx, |h, cx| {
            h.seq = f.seq;
            if h.typed.words(cx) != f.value {
                h.said = f.value.clone();
                h.typed.set(&f.value, window, cx);
            }
        });
    }
    if new && f.first && !p.ghost {
        let focus = focus.clone();
        window.on_next_frame(move |window, cx| window.focus(&focus, cx));
    }
    let label = if v.said.label.is_empty() { f.placeholder.clone() } else { v.said.label.clone() };
    let (many, off) = (made.many, made.off);
    let el: AnyElement = match &held.read(cx).typed {
        Typed::One(i) => Input::root(i, cx).text_color(p.ink).aria_label(label).w_full().min_w_0().h(u(24.)).text_size(u(13.)).line_height(u(16.)).map(|d| if f.mono { d.font_family(MONO) } else { d.font_features(tabular()) }).into_any_element(),
        Typed::Many(t) => {
            let (least, most) = (f32::from(f.lines.0.max(1)), f.lines.1);
            Textarea::root(t, cx)
                .text_color(p.ink)
                .aria_label(label)
                .w_full()
                .min_w_0()
                .min_h(u(least * 16.))
                .when(most > 0, |d| d.max_h(u(f32::from(most.max(f.lines.0)) * 16.)))
                .text_size(u(13.))
                .line_height(u(16.))
                .when(f.mono, |d| d.font_family(MONO))
                .into_any_element()
        }
    };
    let (pen, id, held2) = (p.clone(), v.id.clone(), held.clone());
    let on = focus.is_focused(window);
    div()
        .id(p.id(&v.id, "field-box"))
        .flex()
        .w_full()
        .min_w_0()
        .map(|d| if f.bare { d.px(px(0.)) } else { d.px(u(6.)).rounded(u(4.)).border(px(1.)).border_color(if on { l.line1 } else { l.line2 }) })
        .when(many, |d| d.py(u(if f.bare { 0. } else { 4. })))
        // A press in its box, off its words, is a press on it.
        .on_click(move |_, window, cx| {
            if !off && !focus.is_focused(window) {
                window.focus(&focus, cx);
            }
        })
        .when(!many, |d| {
            d.on_key_down(move |e: &KeyDownEvent, window, cx| {
                let m = e.keystroke.modifiers;
                if e.keystroke.key == "enter" && !m.control && !m.platform && !ui_sdk::kernel::events::is_composing(window, cx) {
                    cx.stop_propagation();
                    let value = held2.read(cx).typed.words(cx);
                    pen.send(&id, Event::Commit { value: json!(value) }, cx);
                }
            })
        })
        .child(el)
        .into_any_element()
}
