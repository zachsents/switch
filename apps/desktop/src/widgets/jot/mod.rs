//! A widget, drawn from `switch_view::View` (`apps/view`): the one tree of parts both apps share, in the
//! app's own look. A `Holder` (`holder.rs`) keeps one widget's `Ui` and does what it asks; `draw.rs`
//! draws its tree with the house's parts (`house/`, `charts/`), `on.rs` and `hands.rs` tell it what
//! happened, `opens.rs` floats what opens, and `paint.rs`, `shader.rs` and `html.rs` draw what an agent
//! wrote by hand.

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
