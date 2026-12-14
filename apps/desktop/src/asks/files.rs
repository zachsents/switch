//! The files on an item, drawn by the chat's own renderer (`attached.rs`), small; in an ask's own
//! window its videos bigger. Each row scrolls sideways on its own. A file the core keeps no copy of
//! (a page's link) is a key that opens it, among the card's links.

use gpui::{AnyElement, App, IntoElement, ParentElement, ScrollHandle, Styled, Window, div};

use crate::attached::{Size, files as drawn, shown_of};
use crate::items::Attachment;
use switch_ui::look::{Look, u};

/// It as a message's file, when the core keeps it.
fn kept(a: &Attachment) -> Option<crate::brain::Attachment> {
    let h = a.blob.as_deref()?.trim_start_matches("sha256:").trim_start_matches("blob:");
    (h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())).then(|| crate::brain::Attachment { blob: h.to_lowercase(), name: a.name.clone(), kind: a.kind.clone(), size: a.size.unwrap_or(0.) })
}

/// Its link, for a file the core keeps no copy of.
pub fn link(a: &Attachment) -> Option<String> {
    kept(a).is_none().then(|| a.url.clone()).flatten().filter(|u| u.starts_with("https://") || u.starts_with("http://"))
}

/// The kept ones of `list`, drawn as a chat draws them; none when there are none.
pub fn files(list: &[&Attachment], own: bool, key: &str, scroll: &ScrollHandle, l: &Look, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let shown: Vec<_> = list.iter().copied().filter_map(kept).map(|a| shown_of(&a)).collect();
    if shown.is_empty() {
        return None;
    }
    let size = if own { Size::Window } else { Size::Ask };
    Some(div().w_full().flex().flex_wrap().items_center().gap(u(8.)).children(drawn(&shown, size, false, key, scroll, l, window, cx)).into_any_element())
}
