//! A person's hands on a live picture (`Feed.inputs`: a browser's tab): their presses, wheel, typing
//! and keys, each an `Event::Input` in the picture's own pixels, as it was before it was made smaller
//! to be drawn.
//!
//! A press on it gives it the keyboard. From then on it has what's typed (an input method's words and
//! accents too), Tab and Shift+Tab, and what's pasted (⌘V, Ctrl+V on Windows, as text); the app's own
//! shortcuts stay the app's. A person leaves it with Escape, which the tab hears too (it shuts what's
//! open there) and which gives the keyboard back, or by pressing anywhere outside it.

use std::cell::Cell;
use std::ops::Range;
use std::rc::Rc;

use gpui::{
    AnyElement, App, Bounds, Context, ElementInputHandler, EntityInputHandler, InteractiveElement, IntoElement, Keystroke, MouseButton, ParentElement, Pixels, Point,
    Styled, UTF16Selection, Window, canvas, div, prelude::*, px,
};
use serde_json::{Value, json};
use switch_view::event::Event;
use switch_view::view::View;
use ui_sdk::kernel::events::set_composing;
use ui_sdk::native::text_field::{KEY_CONTEXT, Paste};

use super::draw::Pen;

/// The point of a picture `own` big, drawn over all of a box, that's under `at`, and how many of its
/// pixels a point is each way. None past its edges.
fn place(b: Bounds<Pixels>, own: (f32, f32), at: Point<Pixels>) -> Option<((f32, f32), (f32, f32))> {
    if b.size.width <= px(0.) || b.size.height <= px(0.) {
        return None;
    }
    let by = (own.0 / f32::from(b.size.width), own.1 / f32::from(b.size.height));
    let (x, y) = (f32::from(at.x - b.origin.x) * by.0, f32::from(at.y - b.origin.y) * by.1);
    (x >= 0. && y >= 0. && x < own.0 && y < own.1).then_some(((x, y), by))
}

/// What a key pressed is to the picture that has the keyboard.
#[derive(Debug, PartialEq)]
pub enum Pressed {
    /// A key of its own, as the web names it.
    Key(Value),
    /// Escape: a key of its own, and the keyboard is let go of.
    Leave(Value),
    Paste,
    /// Words, which come as they're typed (`Typing`), or a shortcut of the app's.
    Not,
}

pub fn pressed(k: &Keystroke, mac: bool) -> Pressed {
    let m = &k.modifiers;
    let named = || json!({ "kind": "key", "key": web_key(&k.key), "mods": super::on::mods(m) });
    let paste = if mac {
        k.key == "v" && m.platform && !m.control && !m.alt && !m.shift
    } else {
        (k.key == "v" && m.control && !m.alt && !m.shift && !m.platform) || (k.key == "insert" && m.shift && !m.control && !m.alt)
    };
    if paste {
        return Pressed::Paste;
    }
    // Shift tapped by itself is a key to gpui, and nothing to a page.
    if m.platform || m.control || k.is_modifier_key() {
        return Pressed::Not;
    }
    if k.key == "escape" && !m.modified() {
        return Pressed::Leave(named());
    }
    // One character's key types it, whatever Option or a dead key makes of it.
    if k.key == "space" || k.key.chars().count() == 1 {
        return Pressed::Not;
    }
    Pressed::Key(named())
}

/// A key as the web names it.
fn web_key(k: &str) -> String {
    match k {
        "up" | "down" | "left" | "right" => format!("Arrow{}{}", k[..1].to_uppercase(), &k[1..]),
        "pageup" => "PageUp".into(),
        "pagedown" => "PageDown".into(),
        k if k.len() > 1 => format!("{}{}", k[..1].to_uppercase(), &k[1..]),
        k => k.into(),
    }
}

/// Words on their way to the tab, as text: none when there's nothing in them to type.
pub fn words(text: &str) -> Option<Value> {
    let text: String = text.replace("\r\n", "\n").chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\t')).collect();
    (!text.is_empty()).then(|| json!({ "kind": "text", "text": text }))
}

/// What's on the clipboard, as the words a paste types.
pub fn pasted(cx: &App) -> Option<Value> {
    words(&cx.read_from_clipboard()?.text()?)
}

/// What the system types into the picture: letters, an accent, an input method's words once they're chosen.
struct Typing {
    marked: Option<usize>,
    /// Where its last press was.
    at: Bounds<Pixels>,
    say: Rc<dyn Fn(Value, &mut App)>,
}

impl Typing {
    /// The words an input method is making, `n` long: till they're chosen its keys are its own.
    fn mark(&mut self, n: Option<usize>, window: &Window, cx: &mut App) {
        if self.marked != n {
            self.marked = n;
            set_composing(window, n.is_some(), cx);
        }
    }
}

impl EntityInputHandler for Typing {
    fn text_for_range(&mut self, _: Range<usize>, _: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        None
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: 0..0, reversed: false })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.map(|n| 0..n)
    }

    fn unmark_text(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.mark(None, window, cx);
    }

    fn replace_text_in_range(&mut self, _: Option<Range<usize>>, text: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.mark(None, window, cx);
        if let Some(value) = words(text) {
            let say = self.say.clone();
            cx.defer(move |cx| say(value, cx));
        }
    }

    fn replace_and_mark_text_in_range(&mut self, _: Option<Range<usize>>, text: &str, _: Option<Range<usize>>, window: &mut Window, cx: &mut Context<Self>) {
        self.mark((!text.is_empty()).then(|| text.encode_utf16().count()), window, cx);
    }

    /// Where an input method's choices open: under the last press.
    fn bounds_for_range(&mut self, _: Range<usize>, _: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        Some(self.at)
    }

    fn character_index_for_point(&mut self, _: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        None
    }

    fn accepts_text_input(&self, _: &mut Window, _: &mut Context<Self>) -> bool {
        true
    }
}

/// What hears them, over all of a picture `own` pixels big.
pub fn hands(v: &View, own: (f32, f32), p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    let at = p.at(&v.id);
    let focus = p.shared.focus_of(&v.id, cx);
    let room = format!("{}:inputs", v.id);
    let say: Rc<dyn Fn(Value, &mut App)> = {
        let (p, id) = (p.clone(), v.id.clone());
        Rc::new(move |value, cx| p.send(&id, Event::Input { value }, cx))
    };
    let typing = {
        let say = say.clone();
        at.state("typing", window, cx, move |_, _| Typing { marked: None, at: Bounds::default(), say })
    };
    let find = {
        let (shared, room) = (p.shared.clone(), room.clone());
        move |at: Point<Pixels>| place(shared.box_of(&room)?, own, at)
    };
    let find2 = find.clone();
    let down = at.state("down", window, cx, |_, _| Rc::new(Cell::new(false))).read(cx).clone();
    let (down2, down3) = (down.clone(), down.clone());
    let (say2, say3, typing2) = (say.clone(), say.clone(), typing.clone());
    let (shared, f1, f2, f3) = (p.shared.clone(), focus.clone(), focus.clone(), focus.clone());
    div()
        .id(at.id("inputs"))
        .absolute()
        .top_0()
        .left_0()
        .size_full()
        .cursor_pointer()
        // As a field is: the page's box takes no letter meant for the tab, and Edit ▸ Paste is the tab's.
        .key_context(KEY_CONTEXT)
        .track_focus(&focus.tab_index(0).tab_stop(true))
        .on_action(move |_: &Paste, _, cx| {
            if let Some(value) = pasted(cx) {
                say3(value, cx);
            }
        })
        .child(
            canvas(
                move |b, _, _| {
                    shared.boxes.borrow_mut().insert(room, b);
                    b
                },
                move |b, _, window, cx| {
                    // Left with words half made: they're let go of.
                    if !f1.is_focused(window) {
                        typing2.update(cx, |t, cx| t.mark(None, window, cx));
                    }
                    window.handle_input(&f1, ElementInputHandler::new(b, typing2), cx)
                },
            )
            .size_full(),
        )
        // A press is one where it's let go of, as a page's is.
        .on_mouse_down(MouseButton::Left, move |e, window, cx| {
            window.focus(&f2, cx);
            typing.update(cx, |t, _| t.at = Bounds::new(e.position, gpui::size(px(1.), px(16.))));
            down.set(true);
        })
        .on_mouse_up(MouseButton::Left, move |e, _, cx| {
            if down2.replace(false)
                && let Some(((x, y), _)) = find(e.position)
            {
                say(json!({ "kind": "click", "x": x.floor(), "y": y.floor(), "count": e.click_count }), cx);
            }
        })
        .on_mouse_up_out(MouseButton::Left, move |_, _, _| down3.set(false))
        .on_mouse_down_out(move |_, window, cx| {
            if f3.is_focused(window) {
                window.blur(cx);
            }
        })
        .on_scroll(move |e, window, cx| {
            cx.stop_propagation();
            let d = e.delta.pixel_delta(window.line_height());
            if let Some(((x, y), by)) = find2(e.position) {
                say2(json!({ "kind": "wheel", "x": x.floor(), "y": y.floor(), "dx": -f32::from(d.x) * by.0, "dy": -f32::from(d.y) * by.1 }), cx);
            }
        })
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{Modifiers, point, size};

    #[test]
    fn a_point_is_in_the_pictures_own_pixels() {
        let b = Bounds::new(point(px(10.), px(20.)), size(px(425.), px(245.)));
        let tab = (1700., 980.);
        assert_eq!(place(b, tab, point(px(10.), px(20.))), Some(((0., 0.), (4., 4.))));
        assert_eq!(place(b, tab, point(px(222.5), px(142.5))), Some(((850., 490.), (4., 4.))));
        assert_eq!(place(b, tab, point(px(435.), px(142.))), None, "past its right edge");
        assert_eq!(place(Bounds::default(), tab, point(px(0.), px(0.))), None);
    }

    fn key(key: &str, m: Modifiers) -> Keystroke {
        Keystroke { modifiers: m, key: key.into(), ..Default::default() }
    }

    #[test]
    fn each_key_goes_where_a_page_would_send_it() {
        let (none, shift) = (Modifiers::default(), Modifiers::shift());
        let (cmd, ctrl, alt) = (Modifiers::command(), Modifiers::control(), Modifiers::alt());
        let named = |k: &str, mods: &[&str]| json!({ "kind": "key", "key": k, "mods": mods });
        for mac in [true, false] {
            assert_eq!(pressed(&key("tab", none), mac), Pressed::Key(named("Tab", &[])));
            assert_eq!(pressed(&key("tab", shift), mac), Pressed::Key(named("Tab", &["shift"])));
            assert_eq!(pressed(&key("left", alt), mac), Pressed::Key(named("ArrowLeft", &["alt"])));
            assert_eq!(pressed(&key("backspace", none), mac), Pressed::Key(named("Backspace", &[])));
            assert_eq!(pressed(&key("escape", none), mac), Pressed::Leave(named("Escape", &[])));
            assert_eq!(pressed(&key("a", none), mac), Pressed::Not, "it's typed");
            assert_eq!(pressed(&key("e", alt), mac), Pressed::Not, "an accent on its way");
            assert_eq!(pressed(&key("space", none), mac), Pressed::Not);
            assert_eq!(pressed(&key("shift", none), mac), Pressed::Not, "tapped by itself");
            assert_eq!(pressed(&key("tab", ctrl), mac), Pressed::Not, "the app's");
            assert_eq!(pressed(&key("v", Modifiers { shift: true, ..if mac { cmd } else { ctrl } }), mac), Pressed::Not);
            // AltGr is Ctrl and Alt on Windows: it types.
            assert_eq!(pressed(&key("v", Modifiers { alt: true, ..ctrl }), mac), Pressed::Not);
        }
        assert_eq!(pressed(&key("v", cmd), true), Pressed::Paste);
        assert_eq!(pressed(&key("v", ctrl), true), Pressed::Not);
        assert_eq!(pressed(&key("v", ctrl), false), Pressed::Paste);
        assert_eq!(pressed(&key("insert", shift), false), Pressed::Paste);
    }

    #[test]
    fn keys_go_to_a_feed_by_the_webs_names() {
        assert_eq!(web_key("up"), "ArrowUp");
        assert_eq!(web_key("pagedown"), "PageDown");
        assert_eq!(web_key("enter"), "Enter");
    }

    #[test]
    fn words_are_typed_without_what_isnt_a_word() {
        assert_eq!(words("two\r\nlines\u{8}"), Some(json!({ "kind": "text", "text": "two\nlines" })));
        assert_eq!(words("\u{1b}"), None);
    }
}
