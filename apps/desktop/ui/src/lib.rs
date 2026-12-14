//! Switch's design system, as the desktop draws it (`apps/desktop/DESIGN.md`): its look (tokens,
//! inks, type), the theme and its presets, the kit's parts, the marks, selectable words and a
//! window's strip; and, for an app outside the desktop, the user's theme followed (`follow`).
//! The desktop uses it as any app does, installing what only it knows (`hooks`).

pub mod follow;
pub mod hooks;
pub mod kit;
pub mod look;
pub mod marks;
pub mod platform;
pub mod select;
pub mod step_icons;
pub mod theme;
