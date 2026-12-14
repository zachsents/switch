//! The platform's own answers the kit needs by default.

/// Whether the event AppKit is handling now is the left button dragged: a window drag started on
/// any other (a stale press, a move with the button up) moves the window by an old offset.
#[cfg(target_os = "macos")]
pub fn left_dragging() -> bool {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSApplication;
    let Some(mtm) = MainThreadMarker::new() else { return false };
    NSApplication::sharedApplication(mtm).currentEvent().is_some_and(|e| e.r#type() == objc2_app_kit::NSEventType::LeftMouseDragged)
}

/// Elsewhere the app says (`Hooks::left_dragging`); by default any move with the button held.
#[cfg(not(target_os = "macos"))]
pub fn left_dragging() -> bool {
    true
}
