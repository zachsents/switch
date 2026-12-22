//! Switch's widgets between their Jot and an app's drawing: what a client draws (`view`), what it says
//! happened and is asked to do (`event`), and where it draws (`env`).

mod code;
mod color;
pub mod env;
pub mod event;
pub mod ffi;
mod look;
#[cfg(test)]
mod made;
mod make;
#[cfg(test)]
mod rows;
pub mod sample;
pub mod sent;
pub mod ui;
pub mod view;
#[cfg(test)]
mod wispr;

pub use env::Env;
pub use event::{Effect, Event};
pub use ui::Ui;
pub use view::View;
