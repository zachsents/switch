//! `appkit`'s calls on Windows (mod.rs names this `appkit` there): the gpui window's HWND, shown,
//! hidden and moved through Win32. What has no Windows counterpart (the About panel, the app's
//! appearance for system panels, full screen's frames) does nothing.

use gpui::{App, Window};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows_sys::Win32::Foundation::{HWND, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GWL_EXSTYLE, GetCursorPos, GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible, LWA_ALPHA, SW_HIDE, SW_RESTORE, SW_SHOW,
    SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SetForegroundWindow, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, ShowWindow, WS_EX_LAYERED,
};

/// The Win32 window behind a gpui window.
pub fn hwnd(window: &Window) -> Option<HWND> {
    let RawWindowHandle::Win32(handle) = HasWindowHandle::window_handle(window).ok()?.as_raw() else { return None };
    Some(handle.hwnd.get() as HWND)
}

thread_local! {
    static AGAIN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Whether the key being handled is one held down, coming again. gpui's interceptors aren't told.
pub fn repeating() -> bool {
    AGAIN.get()
}

/// Notes of each key taken off this thread's queue whether it was down already, before gpui has it.
pub fn hear_repeats() {
    use windows_sys::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{CallNextHookEx, MSG, PM_REMOVE, SetWindowsHookExW, WH_GETMESSAGE, WM_KEYDOWN, WM_SYSKEYDOWN};
    unsafe extern "system" fn hook(code: i32, taken: WPARAM, message: LPARAM) -> LRESULT {
        if code >= 0 && taken == PM_REMOVE as usize {
            // SAFETY: a WH_GETMESSAGE hook is given the message being taken.
            let m = unsafe { &*(message as *const MSG) };
            if matches!(m.message, WM_KEYDOWN | WM_SYSKEYDOWN) {
                AGAIN.set(m.lParam & (1 << 30) != 0);
            }
        }
        // SAFETY: as it was given.
        unsafe { CallNextHookEx(std::ptr::null_mut(), code, taken, message) }
    }
    // SAFETY: a hook of this thread's own, for as long as it runs.
    unsafe { SetWindowsHookExW(WH_GETMESSAGE, Some(hook), std::ptr::null_mut(), GetCurrentThreadId()) };
}

#[cfg(test)]
mod tests {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MSG, PM_NOREMOVE, PM_REMOVE, PeekMessageW, PostThreadMessageW, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN};

    #[test]
    fn a_key_held_down_is_heard_as_one() {
        super::hear_repeats();
        // SAFETY: this thread's own queue, made by the first look at it.
        let take = |message: u32, held: bool| unsafe {
            let mut m: MSG = std::mem::zeroed();
            PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
            assert_ne!(PostThreadMessageW(GetCurrentThreadId(), message, 0x4B, if held { 1 << 30 } else { 1 }), 0);
            assert_ne!(PeekMessageW(&mut m, std::ptr::null_mut(), message, message, PM_REMOVE), 0);
        };
        take(WM_KEYDOWN, false);
        assert!(!super::repeating());
        take(WM_KEYDOWN, true);
        assert!(super::repeating());
        take(WM_KEYUP, true);
        take(WM_KEYDOWN, false);
        assert!(!super::repeating());
        take(WM_SYSKEYDOWN, true);
        assert!(super::repeating());
    }
}

/// Windows shows and hides a window at once already.
pub fn still(_window: &Window) {}

/// Hides the window; the app keeps running. Once this update is over: Windows tells gpui within the
/// call, and gpui, already updating, would drop it.
pub fn hide(window: &Window, cx: &App) {
    let Some(h) = hwnd(window) else { return };
    // SAFETY: a window of this thread; one closed since is none.
    cx.foreground_executor().spawn(async move { _ = unsafe { ShowWindow(h, SW_HIDE) } }).detach();
}

/// How opaque the window is: 0, on screen (so it draws) but not seen; 1, seen.
pub fn set_alpha(window: &Window, alpha: f64) {
    let Some(h) = hwnd(window) else { return };
    // SAFETY: gpui's live window; a layered window takes its alpha as a whole.
    unsafe {
        let style = GetWindowLongPtrW(h, GWL_EXSTYLE);
        if style & WS_EX_LAYERED as isize == 0 {
            SetWindowLongPtrW(h, GWL_EXSTYLE, style | WS_EX_LAYERED as isize);
        }
        SetLayeredWindowAttributes(h, 0, (alpha.clamp(0., 1.) * 255.).round() as u8, LWA_ALPHA);
    }
}

/// Shows the window and brings it forward, once this update is over, as hiding it does. A window
/// made unseen is shown the first time by gpui, which puts it where and as big as it was made
/// (Windows' own show would leave it at the system's default place and size).
pub fn show(window: &Window, cx: &App) {
    let Some(h) = hwnd(window) else { return };
    // SAFETY: gpui's live window, only asked about.
    if unsafe { IsWindowVisible(h) == 0 && IsIconic(h) == 0 } {
        window.activate_window();
        return;
    }
    let shown = async move {
        // SAFETY: a window of this thread; one closed since is none.
        unsafe {
            ShowWindow(h, if IsIconic(h) != 0 { SW_RESTORE } else { SW_SHOW });
            SetForegroundWindow(h);
        }
    };
    cx.foreground_executor().spawn(shown).detach();
}

/// Whether the window is shown and not minimized.
pub fn visible(window: &Window) -> bool {
    // SAFETY: gpui's live window.
    hwnd(window).is_some_and(|h| unsafe { IsWindowVisible(h) != 0 && IsIconic(h) == 0 })
}

fn rect(h: HWND) -> Option<RECT> {
    let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    // SAFETY: a live window, its rectangle written where asked.
    (unsafe { GetWindowRect(h, &mut r) } != 0).then_some(r)
}

/// Where the window's bottom edge is, counted up from the bottom of its display's work area (as
/// AppKit counts), so the callers' arithmetic is the same.
pub fn bottom(window: &Window) -> Option<f64> {
    let h = hwnd(window)?;
    let (r, area) = (rect(h)?, work_area(h)?);
    Some(f64::from(area.bottom - r.bottom))
}

/// Moves the window up or down so its bottom edge is at `y` (counted as `bottom` counts), within
/// its display's work area, once this update is over: Windows tells gpui of the move within the
/// call, which it would drop.
pub fn set_bottom(window: &Window, y: f64, cx: &App) {
    let Some(h) = hwnd(window) else { return };
    let moved = async move {
        // None for a window closed since.
        let (Some(r), Some(area)) = (rect(h), work_area(h)) else { return };
        let height = r.bottom - r.top;
        let top = (area.bottom - y.round() as i32 - height).clamp(area.top, (area.bottom - height).max(area.top));
        // SAFETY: a window of this thread, moved only.
        unsafe { SetWindowPos(h, std::ptr::null_mut(), r.left, top, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE) };
    };
    cx.foreground_executor().spawn(moved).detach();
}

fn work_area(h: HWND) -> Option<RECT> {
    // SAFETY: the monitor of a live window; its info's size is set before it's read.
    unsafe {
        let monitor = MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST);
        let mut info: MONITORINFO = std::mem::zeroed();
        info.cbSize = size_of::<MONITORINFO>() as u32;
        (GetMonitorInfoW(monitor, &mut info) != 0).then_some(info.rcWork)
    }
}

/// No standard About panel on Windows.
pub fn about() {}

/// Windows' own panels follow the system's theme; the app's windows take the theme's colors.
pub fn set_appearance(_a: switch_ui::theme::Appearance) {}

pub fn bring_all_to_front() {}

pub fn app_name() -> String {
    super::instance::NAME.into()
}

pub fn keep_frames_through_full_screen() {}

/// Whether the left button is down now: a window drag only starts with it held.
pub fn left_dragging() -> bool {
    // SAFETY: reads the key's state, nothing more.
    (unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON)) } as u16 & 0x8000) != 0
}

/// The display the pointer is on: none by number here (the caller falls back to the primary).
pub fn pointer_display() -> Option<u32> {
    None
}

/// The window in front, unless it's this app's: what a panel hands the keyboard back to.
pub struct Front(HWND);

impl Front {
    pub fn now() -> Option<Self> {
        // SAFETY: reads which window is in front and whose process it is.
        let h = unsafe { GetForegroundWindow() };
        if h.is_null() {
            return None;
        }
        let mut pid = 0u32;
        unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(h, &mut pid) };
        (pid != std::process::id()).then_some(Self(h))
    }

    pub fn restore(&self) {
        // SAFETY: a window handle; a stale one is refused by Windows.
        unsafe { SetForegroundWindow(self.0) };
    }
}

/// A window with no title bar has no buttons on Windows already.
pub fn hide_buttons(_window: &Window) {}

/// Where the pointer is, in screen pixels.
pub fn pointer() -> Option<(f64, f64)> {
    let mut p = POINT { x: 0, y: 0 };
    // SAFETY: the cursor's position, written where asked.
    (unsafe { GetCursorPos(&mut p) } != 0).then_some((f64::from(p.x), f64::from(p.y)))
}

/// Drags the window by the press under way, as its caption would: Windows' own move loop, which
/// runs until the button's let go (gpui's `start_window_move` is the Mac's alone). It's posted, so
/// the loop starts after the event that asked for it, never inside gpui's handling of it.
pub fn start_move(window: &mut Window) {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::ReleaseCapture;
    use windows_sys::Win32::UI::WindowsAndMessaging::{HTCAPTION, PostMessageW, WM_NCLBUTTONDOWN};
    let Some(h) = hwnd(window) else { return };
    let mut p = POINT { x: 0, y: 0 };
    // SAFETY: gpui's live window; the press is handed to the system as a press on the caption.
    unsafe {
        GetCursorPos(&mut p);
        ReleaseCapture();
        let at = ((p.y as u32 & 0xffff) << 16) | (p.x as u32 & 0xffff);
        PostMessageW(h, WM_NCLBUTTONDOWN, HTCAPTION as usize, at as isize);
    }
}

thread_local! {
    static LATER: std::cell::RefCell<Vec<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(vec![]) };
}

/// Runs `f` on this (the main) thread from the message loop, once gpui's handling of the event
/// under way is over: for what runs a modal loop of its own (Windows' share window), which would
/// otherwise call back into gpui while it's busy.
pub fn later(f: impl FnOnce() + 'static) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{KillTimer, SetTimer};
    unsafe extern "system" fn fire(_: HWND, _: u32, id: usize, _: u32) {
        // SAFETY: the thread's own timer, killed as it fires.
        unsafe { KillTimer(std::ptr::null_mut(), id) };
        let due = LATER.with(|l| std::mem::take(&mut *l.borrow_mut()));
        for f in due {
            f();
        }
    }
    LATER.with(|l| l.borrow_mut().push(Box::new(f)));
    // SAFETY: a thread timer (no window) with a procedure, fired by this thread's message loop.
    unsafe { SetTimer(std::ptr::null_mut(), 0, 0, Some(fire)) };
}
