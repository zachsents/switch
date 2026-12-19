//! A PC of its own, as standalone.rs is a Mac of its own: the app carries the core in `<app
//! dir>\core` (scripts/build-core.ts's output for bun-windows-x64: `switch.exe`, `provider-runtime`,
//! `version`; `switch-keeper.exe` beside the app or in `core`) and runs it here, under this user's
//! ~/.switch, kept running by `switch-keeper.exe` (platform/keeper.rs), which HKCU's Run key starts
//! at login: no admin, no service, no window. At every launch the core it carries is put in
//! (`~/.switch\app\core`) when it isn't the one installed: on first launch, and after each update
//! of the app. Before a swap the core is stopped and the brain copied aside; a core that won't
//! serve within a minute is put back. It only ever touches a ~/.switch it made
//! (`~/.switch\standalone`). A build without a core beside it does nothing here.

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;
use web_time::Instant;

use windows_sys::Win32::Foundation::{CloseHandle, MAX_PATH};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW};
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    QueryFullProcessImageNameW, TerminateProcess,
};

use super::helpers::write_atomic;
use super::keeper;

/// The core's port when it's free; the next free one after it otherwise.
const PORT: u16 = 4871;
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "Switch Core";

fn dir() -> PathBuf {
    keeper::dir()
}

fn app_dir() -> Option<PathBuf> {
    std::env::current_exe()
        .ok()?
        .parent()
        .map(Path::to_path_buf)
}

/// The core this app carries, when it carries one.
pub fn carried() -> Option<PathBuf> {
    let core = app_dir()?.join("core");
    core.join("switch.exe").exists().then_some(core)
}

/// The keeper the app carries: in `core`, else beside the app (where cargo builds it).
fn carried_keeper(core: &Path) -> Option<PathBuf> {
    [core.join(keeper::EXE), app_dir()?.join(keeper::EXE)]
        .into_iter()
        .find(|p| p.exists())
}

fn installed() -> PathBuf {
    dir().join("app").join("core")
}

fn mark() -> PathBuf {
    dir().join("standalone")
}

/// This PC's core is the one this app installs: it has one, and ~/.switch is (or will be) its own.
pub fn ours() -> bool {
    carried().is_some()
        && (mark().exists()
            || !dir().join("brain.db").exists() && !dir().join("config.json").exists())
}

/// A core's build: its `version` (build-core.ts writes it), else its binary's size and time.
fn version(core: &Path) -> String {
    if let Ok(v) = std::fs::read_to_string(core.join("version")) {
        return v.trim().to_string();
    }
    std::fs::metadata(core.join("switch.exe"))
        .map(|m| format!("{}-{:?}", m.len(), m.modified().ok()))
        .unwrap_or_default()
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// HKCU's Run key starts the keeper at login.
fn write_unit() -> Result<(), String> {
    let exe = installed().join(keeper::EXE);
    let value = wide(&format!("\"{}\"", exe.display()));
    let (key, name) = (wide(RUN_KEY), wide(RUN_VALUE));
    // SAFETY: nul-ended strings; the data's size in bytes, with its nul.
    let said = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            name.as_ptr(),
            REG_SZ,
            value.as_ptr().cast(),
            (value.len() * 2) as u32,
        )
    };
    if said == 0 {
        Ok(())
    } else {
        Err(format!("Can't set the core to start at login ({said})"))
    }
}

/// Every process whose program is inside `folder`, ended: what a keeper that wouldn't stop left.
fn end_inside(folder: &Path) {
    let inside = folder.to_string_lossy().to_lowercase();
    // SAFETY: a snapshot of processes, walked with an entry of its size, closed after; each process
    // opened only to read its image's path and end it, closed after.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap as isize == -1 {
            return;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut more = Process32FirstW(snap, &mut entry) != 0;
        while more {
            let h = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                0,
                entry.th32ProcessID,
            );
            if !h.is_null() {
                let mut buf = [0u16; MAX_PATH as usize * 4];
                let mut len = buf.len() as u32;
                if QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len)
                    != 0
                    && String::from_utf16_lossy(&buf[..len as usize])
                        .to_lowercase()
                        .starts_with(&inside)
                {
                    TerminateProcess(h, 1);
                }
                CloseHandle(h);
            }
            more = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
    }
}

fn stop() {
    if !keeper::ask_stop(&dir(), Duration::from_secs(40)) {
        end_inside(&installed());
    }
    // What the core started from its own binary (extensions, scripts' `switch event`) keeps its
    // files open: a swap needs them gone.
    end_inside(&installed());
}

fn start() -> Result<(), String> {
    if keeper::running(&dir()) {
        return Ok(());
    }
    keeper::launch(&installed().join(keeper::EXE))
        .map_err(|e| format!("The core's keeper didn't start ({e})"))?;
    let until = Instant::now() + Duration::from_secs(10);
    while !keeper::running(&dir()) {
        if Instant::now() > until {
            return Err("The core's keeper didn't start".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// Nothing listens on `port`, and it can be had.
fn free(port: u16) -> bool {
    let at = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&at, Duration::from_millis(300)).is_err()
        && std::net::TcpListener::bind(at).is_ok()
}

/// The core's port, as its config names it.
fn port() -> u16 {
    std::fs::read_to_string(dir().join("config.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.get("port").and_then(serde_json::Value::as_u64))
        .and_then(|p| u16::try_from(p).ok())
        .unwrap_or(PORT)
}

/// The core answers on its port within `secs`.
fn serving(secs: u64) -> bool {
    let at = SocketAddr::from(([127, 0, 0, 1], port()));
    let until = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < until {
        if TcpStream::connect_timeout(&at, Duration::from_secs(1)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    false
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// A folder renamed, tried for a few seconds: a scanner may hold a file in it a moment.
fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut tries = 0;
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if tries >= 20 => return Err(e),
            Err(_) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }
}

/// The brain, copied aside before another core opens it: the last three kept.
fn back_up() {
    let brain = dir().join("brain.db");
    if !brain.exists() {
        return;
    }
    let backups = dir().join("backups");
    let _ = std::fs::create_dir_all(&backups);
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
    for ext in ["", "-wal"] {
        let from = dir().join(format!("brain.db{ext}"));
        if from.exists() {
            let _ = std::fs::copy(&from, backups.join(format!("{stamp}-update.db{ext}")));
        }
    }
    let mut kept: Vec<_> = std::fs::read_dir(&backups)
        .into_iter()
        .flatten()
        .flatten()
        .map(|d| d.path())
        .filter(|p| p.to_string_lossy().ends_with("-update.db"))
        .collect();
    kept.sort();
    let drop = kept.len().saturating_sub(3);
    for old in kept.into_iter().take(drop) {
        let _ = std::fs::remove_file(&old);
        let _ = std::fs::remove_file(format!("{}-wal", old.display()));
    }
}

/// Puts the carried core in when it isn't the one installed, and makes sure it runs. Answers what
/// went wrong, if anything. Blocks: run it off the main thread.
pub fn ensure() -> Result<(), String> {
    let Some(core) = carried() else { return Ok(()) };
    if !ours() {
        return Ok(());
    }
    let keeper_exe = carried_keeper(&core).ok_or("No keeper for the core")?;
    std::fs::create_dir_all(dir()).map_err(|e| e.to_string())?;
    if !mark().exists() {
        write_atomic(&mark(), b"", None).map_err(|e| e.to_string())?;
    }
    // The only machine: turns, and what runs on an always-on machine or beside the browser, run
    // here. Its port, the first free from 4871, and where the app finds it.
    let config = dir().join("config.json");
    if !config.exists() {
        let port = (PORT..PORT + 30)
            .find(|p| free(*p))
            .ok_or("No free port for the core")?;
        let body = format!(
            "{{\n  \"port\": {port},\n  \"core\": \"http://127.0.0.1:{port}\",\n  \"provides\": [\"always-on\", \"browser\"]\n}}\n"
        );
        write_atomic(&config, body.as_bytes(), None).map_err(|e| e.to_string())?;
    }
    let live = installed();
    let want = version(&core);
    let fresh = !live.exists() || version(&live) != want;
    if fresh {
        stop();
        back_up();
        let parent = live.parent().ok_or("no folder")?;
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let next = parent.join("core.new");
        let prev = parent.join("core.prev");
        let _ = std::fs::remove_dir_all(&next);
        if copy_dir(&core, &next)
            .and_then(|()| std::fs::copy(&keeper_exe, next.join(keeper::EXE)).map(|_| ()))
            .is_err()
        {
            let _ = std::fs::remove_dir_all(&next);
            return Err("Can't copy the core".into());
        }
        let _ = std::fs::remove_dir_all(&prev);
        if live.exists() {
            rename(&live, &prev).map_err(|e| e.to_string())?;
        }
        rename(&next, &live).map_err(|e| e.to_string())?;
    }
    write_unit()?;
    start()?;
    if serving(60) {
        return Ok(());
    }
    // A new core that won't serve: the one before it put back.
    let prev = live.with_file_name("core.prev");
    if fresh && prev.exists() {
        stop();
        let _ = std::fs::remove_dir_all(&live);
        let _ = rename(&prev, &live);
        if start().is_ok() && serving(60) {
            return Err("The new core didn't start; the one before it runs".into());
        }
    }
    Err("The core didn't start".into())
}

/// Restarts the core, as after its settings change.
pub fn restart() {
    if !ours() {
        return;
    }
    stop();
    if let Err(e) = start() {
        eprintln!("{e}");
    }
}
