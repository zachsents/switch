//! `switch-keeper.exe`: keeps a PC's own core running (src/platform/keeper.rs says how). Windowless;
//! nothing elsewhere.
#![cfg_attr(windows, windows_subsystem = "windows")]

// What the app asks of a keeper (whether it runs, to stop) is the app's.
#[cfg(windows)]
#[allow(dead_code)]
#[path = "platform/keeper.rs"]
mod keeper;

fn main() {
    #[cfg(windows)]
    keeper::keep();
}
