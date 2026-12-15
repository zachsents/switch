//! The desktop's own drawings beside the kit's (`switch_ui::marks`): a widget's icon, the chat's
//! marks, media's glyphs, and how a closed ask ended.

use std::borrow::Cow;

use gpui::{AssetSource, Pixels, SharedString, prelude::*};
use switch_ui::look::Look;
use switch_ui::marks::{drawn, on_256, stop};

/// The app's drawings, by path: the kit's (`switch_ui::marks::load`), `icon/<name>.svg`,
/// `chat/<name>.svg` and `media/<glyph>.svg`.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        let owned = |s: String| Some(Cow::Owned(s.into_bytes()));
        let bare = path.strip_suffix(".svg").unwrap_or(path);
        let found = if let Some(name) = bare.strip_prefix("icon/") {
            // A widget's icon (widgets/basic/icons.rs), on Phosphor's 256 box.
            crate::widgets::basic::icons::icon(name).and_then(|d| owned(on_256(d)))
        } else if let Some(name) = bare.strip_prefix("chat/") {
            crate::chat_marks::load(name).and_then(owned)
        } else if let Some(name) = bare.strip_prefix("media/") {
            crate::media::glyph(name).and_then(|d| owned(on_256(d)))
        } else {
            switch_ui::marks::load(path).and_then(owned)
        };
        Ok(found)
    }

    fn list(&self, _path: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(vec![])
    }
}

/// How a closed ask ended (ask-ending.tsx): sent a paper plane, approved or done a tick, declined a
/// cross, waved off a dash, in the supporting ink; what Approve ran failing is a stop.
pub fn ending(e: crate::items::Ending, size: Pixels, l: &Look) -> gpui::AnyElement {
    use crate::items::Ending;
    let name = match e {
        Ending::Sent => "sent",
        Ending::Approved | Ending::Done => "tick",
        Ending::Declined => "declined",
        Ending::Dismissed => "dismissed",
        Ending::Failed => return stop(size, l).into_any_element(),
    };
    drawn(format!("marks/{name}.svg"), size, l.ink2).into_any_element()
}
