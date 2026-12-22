//! Markdown in a widget: the chat's own, laid in a cell.

use gpui::{AnyElement, App, IntoElement, ParentElement, Styled, Window, div};

use switch_ui::look::{Look, u};

/// Markdown in a cell, selectable, under its own `key`.
pub fn prose(key: String, text: &str, l: &Look, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = *l;
    // The chat's Markdown in the cell's layout: its links (cites, `switchboard:`), its code copied on a
    // click, its task lists and tables, its pictures.
    let doc = window.use_keyed_state(gpui::ElementId::Name(format!("{key}-doc").into()), cx, |_, _| (String::new(), std::rc::Rc::new(crate::markdown::Doc::default())));
    if doc.read(cx).0 != text {
        let parsed = std::rc::Rc::new(crate::markdown::Doc::of(text));
        doc.update(cx, |d, _| *d = (text.to_string(), parsed));
    }
    let doc = doc.read(cx).1.clone();
    let drawn = switch_ui::kit::selecting(key.clone(), window, cx, move |sel, window, cx| {
        let m = crate::markdown::Ctx { id: key, order: 0, sel: sel.clone(), on_link: crate::chat::on_link(), on_picture: crate::chat::on_picture(), ink: None, cell: true, pictures: Default::default(), formulas: Default::default(), reading: None };
        crate::markdown::render(&doc, &m, &l, window, cx).into_any_element()
    });
    div().flex().flex_col().min_w_0().text_size(u(13.)).line_height(u(16.)).text_color(l.ink).child(drawn).into_any_element()
}
