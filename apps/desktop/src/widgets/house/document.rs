//! The house's Document: a document an extension reads (`doc`), its words, threads and notes from
//! its tools (`tools`: `content`, `define`, `ask`, `highlight`, `unhighlight`, `editNote`,
//! `deleteNote`, `comment`, `editComment`, `deleteComment`, `resolve`). In its own window, the
//! reader (`reader.rs`); in a chat or a space's column, one line, its title and size, that opens
//! that window (the extension's `widget` with `{ doc }`).

use gpui::{AnyElement, App, Div, ElementId, FontWeight, InteractiveElement, IntoElement, ParentElement, SharedString, StatefulInteractiveElement, Styled, Window, div, prelude::*};
use serde_json::{Value, json};

use switch_ui::look::u;
use crate::reader::{Data, Reader, Tools};
use crate::widgets::render::Ctx;
use crate::widgets::window::{self, View};

/// The reader on a document, filling its window: made once in `reader`, its keys its own from its first frame.
fn read(app: String, doc: String, tools: Tools, data: Data, reader: impl Into<ElementId>, window: &mut Window, cx: &mut App) -> Div {
    let kept = window.use_keyed_state(reader, cx, move |window, cx| (cx.new(|cx| Reader::new(app, doc, tools, window, cx)), false));
    let (reader, given) = kept.read(cx).clone();
    reader.update(cx, |r, cx| r.take(data, cx));
    if !given {
        kept.update(cx, |k, _| k.1 = true);
        let focus = reader.read(cx).focus();
        window.focus(&focus, cx);
    }
    div().size_full().child(reader)
}

/// The reader on what a widget written in Jot holds of its document (`Ui::document`): its data by the
/// same names, and the `tools` it's read with.
pub fn held(data: &Value, app: &str, widget: &str, key: &str, window: &mut Window, cx: &mut App) -> Div {
    let text = |k: &str| data.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
    let any = |k: &str| data.get(k).cloned().unwrap_or_default();
    let doc = text("doc");
    let of = Data {
        title: text("title"),
        paged: text("format") == "pdf",
        version: data.get("version").and_then(Value::as_f64).unwrap_or(0.) as u64,
        highlights: any("highlights"),
        threads: any("threads"),
        notes: any("notes"),
        seen: any("seen"),
        comments: any("comments"),
        space: text("space"),
        open: text("open"),
        widget: widget.into(),
    };
    let id = SharedString::from(format!("{key}:reader:{doc}"));
    read(app.into(), doc, tools_of(data), of, id, window, cx)
}

fn tools_of(c: &Value) -> Tools {
    let t = |k: &str| c.pointer(&format!("/tools/{k}")).and_then(Value::as_str).unwrap_or_default().to_string();
    Tools { content: t("content"), define: t("define"), ask: t("ask"), highlight: t("highlight"), unhighlight: t("unhighlight"), edit_note: t("editNote"), delete_note: t("deleteNote"), comment: t("comment"), edit_comment: t("editComment"), delete_comment: t("deleteComment"), resolve: t("resolve") }
}

pub fn document(c: &Value, ctx: &Ctx, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = ctx.look;
    let s = &ctx.scope;
    let doc = s.text(c, "doc");
    let title = s.text(c, "title");
    if !ctx.in_window {
        let detail = s.text(c, "detail");
        let threads = s.number(c, "threadCount").unwrap_or(0.) as u64;
        let comments = s.number(c, "commentCount").unwrap_or(0.) as u64;
        let widget = c.get("widget").and_then(Value::as_str).unwrap_or("document").to_string();
        let app = ctx.app().to_string();
        let input = json!({ "doc": doc });
        return div()
            .id(ctx.id(c, "line"))
            .role(gpui::Role::Button)
            .tab_index(0)
            .focus_visible(|st| st.shadow(switch_ui::kit::ring(&l)))
            .flex()
            .items_center()
            .gap(u(8.))
            .h(u(32.))
            .px(u(8.))
            .cursor_pointer()
            .hover(switch_ui::kit::lit(&l))
            .on_click(move |_, _, cx| {
                window::open(View { app: app.clone(), name: widget.clone(), input: Some(input.clone()) }, cx).detach();
            })
            .child(div().flex_1().min_w_0().truncate().text_size(u(13.)).line_height(u(16.)).font_weight(FontWeight::MEDIUM).text_color(l.ink).child(SharedString::from(title)))
            .when(comments > 0, |d| d.child(div().flex_none().text_size(u(12.)).text_color(l.ink3).child(SharedString::from(format!("{comments} {}", if comments == 1 { "comment" } else { "comments" })))))
            .when(threads > 0, |d| d.child(div().flex_none().text_size(u(12.)).text_color(l.ink3).child(SharedString::from(format!("{threads} {}", if threads == 1 { "thread" } else { "threads" })))))
            .when(!detail.is_empty(), |d| d.child(div().flex_none().text_size(u(12.)).text_color(l.ink3).child(SharedString::from(detail))))
            .into_any_element();
    }
    let app = ctx.app().to_string();
    let tools = tools_of(c);
    let data = Data {
        title,
        paged: s.text(c, "format") == "pdf",
        version: s.number(c, "version").unwrap_or(0.) as u64,
        highlights: s.prop(c, "highlights"),
        threads: s.prop(c, "threads"),
        notes: s.prop(c, "notes"),
        seen: s.prop(c, "seen"),
        comments: s.prop(c, "comments"),
        space: s.text(c, "space"),
        open: s.text(c, "open"),
        widget: c.get("widget").and_then(Value::as_str).unwrap_or("document").to_string(),
    };
    read(app, doc, tools, data, ctx.id(c, "reader"), window, cx).into_any_element()
}
