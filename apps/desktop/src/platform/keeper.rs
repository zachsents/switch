//! What keeps a PC's own core running, as launchd's KeepAlive does on a Mac: `switch-keeper.exe`
//! (src/keeper.rs, a windowless program beside the core it keeps, `~/.switch/app/core`), started at
//! login by HKCU's Run key and by the app. It starts `switch.exe` with no console window, its output
//! to the core's log (`%LOCALAPPDATA%\switch\logs\core.log`), and starts it again when it ends, ten
//! seconds apart at most as launchd throttles. One keeper per ~/.switch (a named mutex); asked to
//! stop (a named event), it gives the core Ctrl+C, as launchd gives it SIGTERM, kills it after 30
//! seconds as launchd's ExitTimeOut does, and ends. Both names hold ~/.switch's path, hashed.
//! Shared by the app (platform::standalone) and the keeper itself, so it uses only std and Win32.

#![cfg(windows)]

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use web_time::Instant;

use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::System::Console::{
    AttachConsole, CTRL_C_EVENT, FreeConsole, GenerateConsoleCtrlEvent, SetConsoleCtrlHandler,
};
use windows_sys::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_ANY, RegGetValueW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, CreateMutexW, CreateProcessW, OpenEventW, OpenMutexW, PROCESS_INFORMATION,
    STARTUPINFOW, SetEvent, WaitForSingleObject,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const EVENT_MODIFY_STATE: u32 = 0x0002;
/// launchd's ThrottleInterval: a core that ends sooner waits out the rest before it's started again.
const THROTTLE: Duration = Duration::from_secs(10);
/// launchd's ExitTimeOut, as the Mac's unit sets it.
const EXIT_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_LOG: u64 = 10 * 1024 * 1024;
pub const EXE: &str = "switch-keeper.exe";

/// The core's state folder: $SWITCH_DIR, else ~/.switch.
pub fn dir() -> PathBuf {
    std::env::var("SWITCH_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| dirs::home_dir().unwrap_or_default().join(".switch"))
}

/// Where the core's log goes, as ~/Library/Logs/switch on a Mac.
pub fn logs() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| dir().join("logs"))
        .join("switch")
        .join("logs")
}

/// FNV-1a of the folder's path, lowercased: the same folder's names in the app and the keeper.
fn tag(dir: &Path) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in dir.to_string_lossy().to_lowercase().bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}")
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn mutex_name(dir: &Path) -> Vec<u16> {
    wide(&format!("Local\\switch-core-keeper-{}", tag(dir)))
}

fn event_name(dir: &Path) -> Vec<u16> {
    wide(&format!("Local\\switch-core-stop-{}", tag(dir)))
}

/// A keeper runs for `dir`.
pub fn running(dir: &Path) -> bool {
    let name = mutex_name(dir);
    // SAFETY: a nul-ended name; the handle is closed below.
    let h = unsafe { OpenMutexW(SYNCHRONIZE, 0, name.as_ptr()) };
    if h.is_null() {
        return false;
    }
    // SAFETY: a handle this opened.
    unsafe { CloseHandle(h) };
    true
}

/// Asks `dir`'s keeper to stop its core and end, and waits up to `wait` for it: false if it's still there.
pub fn ask_stop(dir: &Path, wait: Duration) -> bool {
    let name = event_name(dir);
    // SAFETY: a nul-ended name; the handle is closed below.
    let h = unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) };
    if !h.is_null() {
        // SAFETY: a handle this opened, with the right to set it.
        unsafe {
            SetEvent(h);
            CloseHandle(h);
        }
    }
    let until = Instant::now() + wait;
    while running(dir) && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(250));
    }
    !running(dir)
}

/// Starts the keeper at `exe`, apart from this process: out of its job when that's allowed, so it
/// outlives the app however the app was started, and inheriting none of its handles (std's spawn
/// hands a child every inheritable one: the app's own output, redirected to a file, would stay open
/// in the keeper for as long as it runs).
pub fn launch(exe: &Path) -> std::io::Result<()> {
    let app = wide(&exe.to_string_lossy());
    let cwd = wide(&exe.parent().unwrap_or(Path::new(".")).to_string_lossy());
    let spawn = |flags: u32| {
        let mut line = wide(&format!("\"{}\"", exe.display()));
        // SAFETY: zeroed structs of their own size; nul-ended strings; the handles it gives closed.
        unsafe {
            let mut si: STARTUPINFOW = std::mem::zeroed();
            si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            if CreateProcessW(
                app.as_ptr(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                flags,
                std::ptr::null(),
                cwd.as_ptr(),
                &si,
                &mut pi,
            ) == 0
            {
                return Err(std::io::Error::last_os_error());
            }
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
        }
        Ok(())
    };
    spawn(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB).or_else(|_| spawn(DETACHED_PROCESS))
}

fn open_log() -> Option<std::fs::File> {
    let logs = logs();
    std::fs::create_dir_all(&logs).ok()?;
    let log = logs.join("core.log");
    if std::fs::metadata(&log).is_ok_and(|m| m.len() > MAX_LOG) {
        let _ = std::fs::rename(&log, logs.join("core.log.1"));
    }
    // Written at its end, not opened to append: an append-only handle is no child's stdout.
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(&log)
        .ok()?;
    use std::io::Seek;
    f.seek(std::io::SeekFrom::End(0)).ok()?;
    Some(f)
}

/// A string value of the registry's, its variables expanded; "" when it's not there.
fn registry(root: HKEY, key: &str, value: &str) -> String {
    let (key, value) = (wide(key), wide(value));
    let mut buf = vec![0u16; 32_768];
    let mut size = (buf.len() * 2) as u32;
    // SAFETY: nul-ended names; a buffer of `size` bytes.
    let said = unsafe {
        RegGetValueW(
            root,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_ANY,
            std::ptr::null_mut(),
            buf.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if said != 0 {
        return String::new();
    }
    // Up to its nul: an expanded value's size is the room it asked, not what it holds.
    let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// PATH as a login now would have it (the system's, then the user's): what was installed since
/// the keeper started (Git, Python, a provider's CLI) is found.
fn login_path() -> Option<String> {
    let system = registry(
        HKEY_LOCAL_MACHINE,
        r"SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
        "Path",
    );
    let user = registry(HKEY_CURRENT_USER, "Environment", "Path");
    let joined: Vec<&str> = [system.as_str(), user.as_str()]
        .into_iter()
        .filter(|p| !p.is_empty())
        .collect();
    (!joined.is_empty()).then(|| joined.join(";"))
}

fn start(core: &Path) -> std::io::Result<Child> {
    let mut cmd = Command::new(core);
    cmd.current_dir(dirs::home_dir().unwrap_or_default())
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .env_remove("BUN_BE_BUN");
    if let Some(path) = login_path() {
        cmd.env("PATH", path);
    }
    match open_log() {
        Some(log) => {
            let err = log.try_clone()?;
            cmd.stdout(log).stderr(err);
        }
        None => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    cmd.spawn()
}

/// Ctrl+C to `child`'s console (hidden, its own), then its end within the timeout; else it's killed.
fn stop(child: &mut Child) {
    // SAFETY: this program has no console of its own to lose; it attaches to the core's, ignores
    // the event itself, sends it to every process on that console, and lets the console go.
    unsafe {
        FreeConsole();
        if AttachConsole(child.id()) != 0 {
            SetConsoleCtrlHandler(None, 1);
            GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
            FreeConsole();
        }
    }
    let until = Instant::now() + EXIT_TIMEOUT;
    while Instant::now() < until {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// The keeper: runs the core beside it until asked to stop. Returns at once when another keeper
/// has this folder.
pub fn keep() {
    let dir = dir();
    let Some(core) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.join("switch.exe")))
    else {
        return;
    };
    let name = mutex_name(&dir);
    // SAFETY: a nul-ended name; held till this process ends.
    let mutex: HANDLE = unsafe { CreateMutexW(std::ptr::null(), 1, name.as_ptr()) };
    // SAFETY: no preconditions.
    if mutex.is_null() || unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        return;
    }
    let ename = event_name(&dir);
    // SAFETY: a nul-ended name; a manual-reset event, unset, held till this process ends.
    let stop_event: HANDLE = unsafe { CreateEventW(std::ptr::null(), 1, 0, ename.as_ptr()) };
    if stop_event.is_null() {
        return;
    }
    loop {
        let began = Instant::now();
        let mut child = match start(&core) {
            Ok(c) => c,
            Err(e) => {
                if let Some(mut log) = open_log() {
                    use std::io::Write;
                    let _ = writeln!(log, "keeper: can't start {}: {e}", core.display());
                }
                // SAFETY: an event this made.
                if unsafe { WaitForSingleObject(stop_event, THROTTLE.as_millis() as u32) }
                    == WAIT_OBJECT_0
                {
                    return;
                }
                continue;
            }
        };
        loop {
            // SAFETY: an event this made.
            if unsafe { WaitForSingleObject(stop_event, 500) } == WAIT_OBJECT_0 {
                stop(&mut child);
                return;
            }
            if child.try_wait().ok().flatten().is_some() {
                break;
            }
            if !core.exists() {
                // Its core gone (removed, or moved aside by a swap): nothing to keep.
                stop(&mut child);
                return;
            }
        }
        let ran = began.elapsed();
        if ran < THROTTLE {
            // SAFETY: an event this made.
            if unsafe { WaitForSingleObject(stop_event, (THROTTLE - ran).as_millis() as u32) }
                == WAIT_OBJECT_0
            {
                return;
            }
        }
        if !core.exists() {
            return;
        }
    }
}
