//! A document an extension reads (`doc`), filling its window: the reader (`reader.rs`) on its words,
//! threads and notes, from its tools (`tools`: `content`, `define`, `ask`, `highlight`, `unhighlight`,
//! `editNote`, `deleteNote`, `comment`, `editComment`, `deleteComment`, `resolve`).

use gpui::{App, Div, ElementId, InteractiveElement, ParentElement, SharedString, Styled, Window, div, prelude::*};
use serde_json::Value;

use crate::reader::{Data, Reader, Tools};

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

/// The reader on what a widget holds of its document (`Ui::document`): its data by the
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

