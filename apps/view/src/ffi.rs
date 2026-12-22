//! `Ui` for a client that isn't Rust (the iPhone), over C: JSON in, JSON out, both UTF-8 with their
//! lengths. What's returned is freed with `switch_view_free_text`.
//!
//! What every function here asks of its caller: a `ui` came from `switch_view_new`, hasn't been freed
//! and is used from one thread at a time; bytes are `len` readable ones (or `len` is 0) and stay
//! while the call runs; a `Text` is given back once.

use std::ffi::c_void;
use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::env::Env;
use crate::event::{Effect, Event};
use crate::ui::{Frame, Ui};

/// Bytes the caller owns until it gives them back.
#[repr(C)]
pub struct Text {
    pub ptr: *mut u8,
    pub len: usize,
}

fn give(v: &impl Serialize) -> Text {
    let bytes = serde_json::to_vec(v).unwrap_or_else(|_| b"null".to_vec()).into_boxed_slice();
    let len = bytes.len();
    Text { ptr: Box::into_raw(bytes).cast(), len }
}

/// # Safety
/// `ptr` is `len` readable bytes (or `len` is 0).
unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 { &[] } else { unsafe { std::slice::from_raw_parts(ptr, len) } }
}

/// # Safety
/// As `bytes`.
unsafe fn read<T: DeserializeOwned>(ptr: *const u8, len: usize) -> Option<T> {
    serde_json::from_slice(unsafe { bytes(ptr, len) }).ok()
}

/// # Safety
/// As `bytes`.
unsafe fn words<'a>(ptr: *const u8, len: usize) -> &'a str {
    std::str::from_utf8(unsafe { bytes(ptr, len) }).unwrap_or_default()
}

/// Runs `f` on the `Ui`; a panic in it is an empty answer, never the app's end.
///
/// # Safety
/// `ui` came from `switch_view_new` and hasn't been freed.
unsafe fn on<T: Default>(ui: *mut c_void, f: impl FnOnce(&mut Ui) -> T) -> T {
    let Some(ui) = (unsafe { ui.cast::<Ui>().as_mut() }) else { return T::default() };
    catch_unwind(AssertUnwindSafe(|| f(ui))).unwrap_or_default()
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_free_text(t: Text) {
    if !t.ptr.is_null() {
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(t.ptr, t.len)) });
    }
}

/// A `Ui` drawn with an `Env`.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_new(env: *const u8, len: usize) -> *mut c_void {
    let env = unsafe { read::<Env>(env, len) }.unwrap_or_default();
    Box::into_raw(Box::new(Ui::new(env))).cast()
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_free(ui: *mut c_void) {
    if !ui.is_null() {
        drop(unsafe { Box::from_raw(ui.cast::<Ui>()) });
    }
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_env(ui: *mut c_void, env: *const u8, len: usize) {
    if let Some(env) = unsafe { read::<Env>(env, len) } {
        unsafe { on(ui, |ui| ui.env(env)) }
    }
}

/// The widget's messages, as the core sent them. Answers its effects.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_load(ui: *mut c_void, messages: *const u8, len: usize) -> Text {
    let messages: Value = unsafe { read(messages, len) }.unwrap_or_default();
    give(&unsafe { on(ui, |ui| ui.load(&messages)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_data(ui: *mut c_void, path: *const u8, path_len: usize, value: *const u8, value_len: usize) -> Text {
    let value: Value = unsafe { read(value, value_len) }.unwrap_or_default();
    let path = unsafe { words(path, path_len) };
    give(&unsafe { on(ui, |ui| ui.data(path, value)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_state(ui: *mut c_void, values: *const u8, len: usize) -> Text {
    let values: Value = unsafe { read(values, len) }.unwrap_or_default();
    give(&unsafe { on(ui, |ui| ui.state(values)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_rev(ui: *mut c_void) -> u64 {
    unsafe { on(ui, |ui| ui.rev()) }
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_view(ui: *mut c_void) -> Text {
    give(&unsafe { on(ui, |ui| Some(ui.view())) }.as_deref())
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_empty(ui: *mut c_void) -> bool {
    unsafe { on(ui, |ui| ui.empty()) }
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_meta(ui: *mut c_void) -> Text {
    give(&unsafe { on(ui, |ui| ui.meta()) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_event(ui: *mut c_void, view: *const u8, view_len: usize, event: *const u8, len: usize) -> Text {
    let Some(event) = (unsafe { read::<Event>(event, len) }) else { return give(&Vec::<Effect>::new()) };
    let view = unsafe { words(view, view_len) };
    give(&unsafe { on(ui, |ui| ui.event(view, event)) })
}

/// `ok`: what the tool answered; else `got` is what it said went wrong, as JSON's string.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_settled(ui: *mut c_void, call: *const u8, call_len: usize, ok: bool, got: *const u8, len: usize) -> Text {
    let call = unsafe { words(call, call_len) };
    let got: Value = unsafe { read(got, len) }.unwrap_or_default();
    let got = if ok { Ok(got) } else { Err(got.as_str().unwrap_or("failed").to_string()) };
    give(&unsafe { on(ui, |ui| ui.settled(call, got)) })
}

/// `why`: a few words beside a no; empty when there are none.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_answered(ui: *mut c_void, call: *const u8, call_len: usize, yes: bool, why: *const u8, why_len: usize) -> Text {
    let (call, why) = unsafe { (words(call, call_len), words(why, why_len)) };
    give(&unsafe { on(ui, |ui| ui.answered(call, yes, why)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_fixing(ui: *mut c_void, node: *const u8, node_len: usize, fixing: bool) {
    let node = unsafe { words(node, node_len) };
    unsafe { on(ui, |ui| ui.fixing(node, fixing)) }
}

/// When it next wants a tick, in ms since 1970; 0 for never.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_wake(ui: *mut c_void) -> f64 {
    unsafe { on(ui, |ui| ui.wake().unwrap_or(0.)) }
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_tick(ui: *mut c_void, now: f64) -> Text {
    give(&unsafe { on(ui, |ui| ui.tick(now)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_canvas(ui: *mut c_void, view: *const u8, view_len: usize, frame: *const u8, len: usize) -> Text {
    let frame: Frame = unsafe { read(frame, len) }.unwrap_or_default();
    let view = unsafe { words(view, view_len) };
    give(&unsafe { on(ui, |ui| ui.canvas(view, frame)) })
}

/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_shader(ui: *mut c_void, view: *const u8, view_len: usize, frame: *const u8, len: usize) -> Text {
    let frame: Frame = unsafe { read(frame, len) }.unwrap_or_default();
    let view = unsafe { words(view, view_len) };
    give(&unsafe { on(ui, |ui| ui.shader(view, frame)) })
}

/// The parts' samples (`sample.rs`), for the app's own check of what it draws: `opened`, with all that
/// opens open.
///
/// # Safety
/// As the module says.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn switch_view_sample(opened: bool) -> Text {
    give(&if opened { crate::sample::opened() } else { crate::sample::all() })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    /// Every function a source names after `lead`, and how many arguments it takes.
    fn named(source: &str, lead: &str) -> BTreeMap<String, usize> {
        let code: String = source.lines().filter(|l| !l.trim_start().starts_with("//")).flat_map(|l| [l, "\n"]).collect();
        code.split(lead)
            .skip(1)
            .filter_map(|rest| {
                let (name, rest) = rest.split_once('(')?;
                let takes = rest.split_once(')')?.0;
                Some((name.to_string(), takes.split(',').filter(|a| !a.trim().is_empty()).count()))
            })
            .collect()
    }

    #[test]
    fn the_header_declares_what_there_is() {
        let c = named(include_str!("../include/switch_view.h"), "switch_view_");
        let rust = named(include_str!("ffi.rs").split("mod tests").next().unwrap_or_default(), "fn switch_view_");
        assert!(c.len() > 15);
        assert_eq!(c, rust);
    }
}
