//! The exe's place in Windows, as an app bundle's Info.plist and Launch Services give a Mac app its
//! own: one copy per user (a second launch, or a `switchboard://` link Windows opens it with, reaches
//! the running one and goes, as macOS hands an app its links), the app's identity for the taskbar and
//! toasts (its AppUserModelID, the id the Start menu's shortcut names), the link scheme when the
//! build names one (`SWITCH_APP_SCHEME`, bundle.sh's), and the installed version the uninstaller
//! shows, kept right after an update.
//!
//! The running copy listens on a named pipe of its own (`\\.\pipe\<id>.<user>`), made as its first
//! instance so two copies starting at once can't both have it; a second copy writes the link it was
//! opened with (or nothing: "come forward") there and exits.

use std::sync::OnceLock;
use std::time::Duration;
use web_time::Instant;

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, GENERIC_WRITE, GetLastError, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING, PIPE_ACCESS_INBOUND, ReadFile, WriteFile};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT, WaitNamedPipeW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};

use super::helpers::ID;

/// The scheme this build opens, when it names one.
const SCHEME: Option<&str> = option_env!("SWITCH_APP_SCHEME");
/// The app's name, as its build names it.
pub const NAME: &str = match option_env!("SWITCH_APP_NAME") {
    Some(n) if !n.is_empty() => n,
    _ => "Switch",
};
/// The longest link a second copy hands over.
const MOST: usize = 32 * 1024;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// This user's pipe: the app's id and the user's name (a pipe's name is the machine's).
fn pipe() -> Vec<u16> {
    let user: String = std::env::var("USERNAME").unwrap_or_default().chars().filter(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_')).collect();
    wide(&format!(r"\\.\pipe\{}.{user}", ID.as_str()))
}

/// The first copy's pipe, made at `claim`, until `serve` takes it.
struct Pipe(HANDLE);
// SAFETY: a pipe handle is the process's, usable from any thread.
unsafe impl Send for Pipe {}
unsafe impl Sync for Pipe {}
static FIRST: OnceLock<std::sync::Mutex<Option<Pipe>>> = OnceLock::new();

/// A pipe instance to wait on: the first (`first`), which fails while another copy has the name.
fn instance(first: bool) -> Option<HANDLE> {
    let flags = PIPE_ACCESS_INBOUND | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
    // SAFETY: a name that lives through the call; no security attributes (this user's default).
    let h = unsafe {
        CreateNamedPipeW(pipe().as_ptr(), flags, PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, PIPE_UNLIMITED_INSTANCES, 0, MOST as u32, 0, std::ptr::null())
    };
    (h != INVALID_HANDLE_VALUE).then_some(h)
}

/// What this launch was opened with: a link, or nothing.
fn link_given() -> String {
    std::env::args().skip(1).find(|a| a.contains("://") || SCHEME.is_some_and(|s| a.starts_with(&format!("{s}:")))).unwrap_or_default()
}

/// Hands `what` to the copy that runs; false when none answers.
fn hand_over(what: &str) -> Result<(), u32> {
    // SAFETY: the pipe's name lives through the call; the handle is closed after the one write.
    unsafe {
        let h = CreateFileW(pipe().as_ptr(), GENERIC_WRITE, 0, std::ptr::null(), OPEN_EXISTING, 0, std::ptr::null_mut());
        if h == INVALID_HANDLE_VALUE {
            return Err(GetLastError());
        }
        // The running copy may bring its window forward: Windows lets only the app in front give that.
        AllowSetForegroundWindow(ASFW_ANY);
        let bytes = what.as_bytes();
        let mut wrote = 0u32;
        let ok = WriteFile(h, bytes.as_ptr(), bytes.len().min(MOST) as u32, &mut wrote, std::ptr::null_mut()) != 0;
        CloseHandle(h);
        if ok { Ok(()) } else { Err(GetLastError()) }
    }
}

/// At launch, before anything else runs: this is the user's one copy, or the one that runs is
/// handed this launch's link and this one exits. A quiet test copy runs beside the live one.
pub fn claim() {
    if crate::outbox::quiet() {
        return;
    }
    let what = link_given();
    // A copy that's quitting (an update's relaunch) lets go of the name in a moment.
    let until = Instant::now() + Duration::from_secs(5);
    while Instant::now() < until {
        if let Some(h) = instance(true) {
            let _ = FIRST.set(std::sync::Mutex::new(Some(Pipe(h))));
            return;
        }
        match hand_over(&what) {
            Ok(()) => std::process::exit(0),
            // SAFETY: waits on the pipe's name for a free instance.
            Err(e) if e == ERROR_PIPE_BUSY => unsafe {
                WaitNamedPipeW(pipe().as_ptr(), 1000);
            },
            Err(_) => std::thread::sleep(Duration::from_millis(100)),
        }
    }
    log::warn!("Another copy holds the app's pipe and doesn't answer: running anyway");
}

/// Once the app runs: what a later launch hands over comes to `links` ("" brings the window
/// forward), and so does the link this one was opened with.
pub fn serve(links: futures::channel::mpsc::UnboundedSender<String>) {
    let given = link_given();
    if !given.is_empty() {
        let _ = links.unbounded_send(given);
    }
    let Some(first) = FIRST.get().and_then(|f| f.lock().ok()?.take()) else { return };
    std::thread::Builder::new()
        .name("instance".into())
        .spawn(move || {
            // The whole handle moves here (not just its pointer).
            let first = first;
            let mut h = first.0;
            loop {
                // SAFETY: a pipe instance of this process, waited on, read once, then closed; the
                // next one is made before it closes, so the name is never free for a second copy.
                unsafe {
                    let connected = ConnectNamedPipe(h, std::ptr::null_mut()) != 0 || GetLastError() == ERROR_PIPE_CONNECTED;
                    let Some(next) = instance(false) else { return };
                    if connected {
                        let mut buf = vec![0u8; MOST];
                        let mut read = 0u32;
                        if ReadFile(h, buf.as_mut_ptr(), MOST as u32, &mut read, std::ptr::null_mut()) != 0 {
                            buf.truncate(read as usize);
                            let what = String::from_utf8_lossy(&buf).trim().to_string();
                            log::info!("Another launch: {}", if what.is_empty() { "come forward" } else { what.as_str() });
                            if links.unbounded_send(what).is_err() {
                                return;
                            }
                        }
                        DisconnectNamedPipe(h);
                    }
                    CloseHandle(h);
                    h = next;
                }
            }
        })
        .ok();
}

/// As the app starts: its identity for the taskbar and toasts, its link scheme, and the version
/// the uninstaller shows. A quiet copy leaves the installed app's registration as it is.
pub fn register(cx: &mut gpui::App) {
    cx.set_app_identity(ID.as_str(), NAME);
    if crate::outbox::quiet() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().to_string();
    let classes = windows_registry::CURRENT_USER;
    if let Some(scheme) = SCHEME.filter(|s| !s.is_empty()) {
        let done = (|| -> windows_registry::Result<()> {
            let key = classes.create(format!(r"Software\Classes\{scheme}"))?;
            key.set_string("", &format!("URL:{NAME}"))?;
            key.set_string("URL Protocol", "")?;
            classes.create(format!(r"Software\Classes\{scheme}\DefaultIcon"))?.set_string("", &format!("\"{exe}\",0"))?;
            classes.create(format!(r"Software\Classes\{scheme}\shell\open\command"))?.set_string("", &format!("\"{exe}\" \"%1\""))?;
            Ok(())
        })();
        if let Err(e) = done {
            log::warn!("Couldn't register {scheme}:// links: {e}");
        }
    }
    // Installed (the installer's uninstall entry): it shows the version that runs now.
    if let Ok(key) = classes.options().read().write().open(format!(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\{}_is1", ID.as_str())) {
        let _ = key.set_string("DisplayVersion", super::update::VERSION);
    }
}
