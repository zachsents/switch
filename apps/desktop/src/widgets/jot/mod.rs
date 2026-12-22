//! A widget written in Jot, drawn from `switch_view::View` (`apps/view`): the one tree of parts both
//! apps share, in the app's own look. A `Holder` (`holder.rs`) keeps one widget's `Ui` and does what
//! it asks; `draw.rs` draws its tree on the drawing today's widgets use (`house/`, `basic/`,
//! `charts/`), `on.rs` and `hands.rs` tell it what happened, `opens.rs` floats what opens, and `paint.rs`,
//! `shader.rs` and `html.rs` draw what an agent wrote by hand.

pub mod draw;
pub mod fields;
pub mod hands;
pub mod holder;
pub mod html;
pub mod keys;
pub mod on;
pub mod opens;
pub mod paint;
pub mod parts;
pub mod shader;
#[cfg(feature = "shot")]
pub mod shot;

/// Whether a `catalogId` is Jot's: its catalog, on its own host.
fn catalog(id: &str) -> bool {
    id.starts_with("https://jotui.") && id.ends_with("/catalog/v1.json")
}

/// Whether widgets are asked for as Jot (`&jot=1`). No app people get asks yet: turning it on for
/// everyone is `ASKS = true`.
const ASKS: bool = false;

pub fn asks() -> bool {
    ASKS || (cfg!(feature = "shot") && std::env::var_os("SWITCH_GPUI_JOT").is_some())
}

/// Whether a widget's messages are Jot's.
pub fn is(messages: &[serde_json::Value]) -> bool {
    messages.iter().any(|m| m.pointer("/createSurface/catalogId").and_then(serde_json::Value::as_str).is_some_and(catalog))
}
