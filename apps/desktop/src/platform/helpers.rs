//! The app's native helpers (native/, built by build.rs), beside its binary: in the bundle,
//! Contents/MacOS; in a run from the target folder, the folder (the desktop's `bun/native.ts`).

use std::path::PathBuf;

pub fn native_helper(name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    [dir.join(name), dir.join("../Resources/bin").join(name)].into_iter().find(|p| p.exists())
}

/// This Mac's home folder.
pub fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_default()
}

/// Writes `data` to `path` whole: beside itself first, then moved in, so no half a file is ever read.
pub fn write_atomic(path: &std::path::Path, data: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let part = path.with_extension(format!("{}.part", std::process::id()));
    std::fs::write(&part, data)?;
    #[cfg(not(unix))]
    let _ = mode;
    #[cfg(unix)]
    if let Some(mode) = mode {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&part, std::fs::Permissions::from_mode(mode))?;
    }
    std::fs::rename(&part, path)
}

/// Milliseconds since the epoch.
pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.).unwrap_or(0.)
}

/// A test copy run beside the live app (`SWITCH_GPUI_QUIET=1`, as the outbox has it, or the
/// desktop's `SWITCH_QUIET=1`) neither reports nor dials in as the desktop.
pub fn quiet() -> bool {
    crate::outbox::quiet()
}

/// The app bundle this runs from: …/Name.app.
pub fn bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let s = exe.to_string_lossy();
    let at = s.find(".app/")?;
    Some(PathBuf::from(&s[..at + 4]))
}

/// Whether this copy is the one installed as the live app (`/Applications/Switchboard.app`): a
/// side-by-side build, a test build or a quiet copy never is.
pub fn is_live() -> bool {
    let canon = |p: &std::path::Path| std::fs::canonicalize(p).ok();
    !crate::outbox::quiet() && bundle().and_then(|b| canon(&b)).is_some_and(|b| Some(b) == canon(std::path::Path::new("/Applications/Switchboard.app")))
}

/// The app's id on Windows, as its build names it (`SWITCH_APP_ID`, bundle.sh's); `switch.local.dev`
/// for a build that names none.
#[cfg(windows)]
pub static ID: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| option_env!("SWITCH_APP_ID").filter(|s| !s.is_empty()).unwrap_or("switch.local.dev").to_string());

/// The app's id, as its bundle says; `switch.local.dev` outside one.
#[cfg(not(windows))]
pub static ID: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    bundle()
        .and_then(|app| {
            let out = std::process::Command::new("/usr/bin/plutil").args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"]).arg(app.join("Contents/Info.plist")).output().ok()?;
            out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "switch.local.dev".into())
});

/// The app's own state folder: ~/Library/Application Support/<id>.
#[cfg(target_os = "macos")]
pub fn support() -> PathBuf {
    home().join("Library/Application Support").join(&*ID)
}

/// The app's own state folder elsewhere: the system's data folder (%APPDATA% on Windows), <id>.
#[cfg(not(target_os = "macos"))]
pub fn support() -> PathBuf {
    dirs::data_dir().unwrap_or_else(home).join(&*ID)
}

/// Opens a file or an address with what the system opens it with: its default app, the browser.
pub fn open_external(target: &std::ffi::OsStr) {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("/usr/bin/open").arg(target).spawn();
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let wide: Vec<u16> = target.encode_wide().chain(std::iter::once(0)).collect();
        let verb: Vec<u16> = "open".encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: nul-terminated strings that outlive the call; no window, folder or parameters.
        let r = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), wide.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
        if (r as isize) <= 32 {
            log::warn!("open {}: ShellExecute answered {}", target.to_string_lossy(), r as isize);
        }
    }
}

/// What this computer is called in the app's words: "Mac", "PC".
pub const MACHINE: &str = if cfg!(target_os = "macos") { "Mac" } else { "PC" };
