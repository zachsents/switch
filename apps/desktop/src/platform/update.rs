//! Updates from the deploy's feed, as the desktop's `bun/update.ts` (T3 Code's way): checked at
//! launch, whenever the window comes forward or goes back, and every ten minutes, downloaded in the
//! background. One is applied (a relaunch) once the person is away from Switch, by the rule that
//! holds a deploy (the core's `present` page, ship.sh's `present`): they wrote in the last 15 min,
//! or wrote in the last 2 h and a space turn of theirs runs or a Mac sees them at it, on any Mac,
//! not this window's focus (a Mac they reach over Universal Control has neither). A core that
//! doesn't answer holds it too; 4 h after it was downloaded it goes anyway. Never while the user is
//! typing (a key in a field in the last minute) or dictating, as old Switchboard's hold.rs held it.
//! On Mac, a normal quit installs without reopening. Restart to update in the titlebar or Settings
//! applies it now (UpdateNow). Settings reads what's running and what
//! waits (`settings::Updates`).
//!
//! It can't loop: each version is put in by itself once (an apply that fails relaunches the old app,
//! which mustn't try it again), never one that's already running, and after one that didn't take it
//! waits, longer each time, before trying any.
//!
//! The feed is the one `scripts/ship.sh` publishes for this app: `<feed>/update.json` names the
//! version, its commit, its zip (the app, as `ditto` packs it) and the zip's SHA-256. The feed's
//! address, the version and the commit are the build's (`SWITCH_GPUI_UPDATES`, `SWITCH_APP_VERSION`,
//! `SWITCH_BUILD_HASH`); a build without a feed is the dev channel, which never updates.
//!
//! A build for a public feed (GitHub Releases, scripts/release.sh) also carries the feed's public key
//! (`SWITCH_UPDATE_KEY`, Ed25519): its update.json is then taken only with a good `sig` over what it
//! names. Either way, an update goes in only when it's signed by the same team as the app running.
//!
//! On Windows (update_windows.rs) the same, from the same release: `update-windows.json` beside the
//! Mac's names the app folder zipped, signed with the same key over its own words; the new exe's
//! Authenticode signer must be the running one's, and the folder is swapped in by a small script
//! once the app has quit, the old one put back if the new one doesn't start.

use std::path::PathBuf;
#[cfg(not(windows))]
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use gpui::{App, AppContext, AsyncApp, Entity, Global};

use crate::settings::{UpdateNow, Updates as Told};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::helpers::{now_ms, support, write_atomic};
use crate::local::local;
use crate::net::Net;

const CHECK_EVERY: Duration = Duration::from_secs(10 * 60);
/// How often a waiting update asks whether they're away.
const AWAY_EVERY: Duration = Duration::from_secs(30);
/// A waiting update goes in this long after it was downloaded, away or not (a deploy's cap).
const HOLD_MAX: Duration = Duration::from_secs(4 * 60 * 60);
/// How long the core has to say whether they're away.
const ASK_FOR: Duration = Duration::from_secs(20);
/// How long after their last keystroke they still count as typing (old hold.rs).
const TYPING_MS: f64 = 60_000.;
const BACKOFF_MS: f64 = 10. * 60_000.;
const BACKOFF_MAX_MS: f64 = 6. * 60. * 60_000.;

pub const FEED: Option<&str> = option_env!("SWITCH_GPUI_UPDATES");
/// The feed's Ed25519 public key, base64; none for a feed that isn't signed (the tailnet's).
const KEY: Option<&str> = option_env!("SWITCH_UPDATE_KEY");
/// The build's version; a build that names none is "0.0.1", as the desktop's.
pub const VERSION: &str = match option_env!("SWITCH_APP_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => "0.0.1",
};
pub const HASH: &str = match option_env!("SWITCH_BUILD_HASH") {
    Some(h) => h,
    None => "",
};

/// The version running, and one downloaded that waits to be applied ("" for none).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Update {
    pub current: String,
    pub waiting: String,
}

/// What the feed names.
#[derive(Clone, Debug, Default, Deserialize)]
struct Info {
    version: String,
    hash: String,
    url: String,
    sha256: String,
    #[serde(default)]
    sig: String,
}

/// What the feed's key signs: every field the app acts on.
fn signed_part(i: &Info) -> String {
    format!("{}\n{}\n{}\n{}\n{}", sys::SIGNED, i.version, i.hash, i.url, i.sha256)
}

/// The update.json is the feed's own, when the build names a key.
fn verified(i: &Info) -> Result<(), String> {
    let Some(key) = KEY.filter(|k| !k.is_empty()) else { return Ok(()) };
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let key: [u8; 32] = b64.decode(key).ok().and_then(|k| k.try_into().ok()).ok_or("the build's update key is bad")?;
    let sig: [u8; 64] = b64.decode(&i.sig).ok().and_then(|s| s.try_into().ok()).ok_or("the update isn't signed")?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(&key).map_err(|e| e.to_string())?;
    key.verify_strict(signed_part(i).as_bytes(), &ed25519_dalek::Signature::from_bytes(&sig)).map_err(|_| "the update's signature doesn't match".to_string())
}

/// The Mac's side: `update.json`, the app as `ditto` packs it, its team, and its swap.
#[cfg(not(windows))]
mod sys {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::super::helpers::bundle;

    pub const MANIFEST: &str = "update.json";
    /// The words the feed's key signs first.
    pub const SIGNED: &str = "switch-update";

    /// The app this runs as.
    pub fn live() -> Option<PathBuf> {
        bundle()
    }

    /// The app unpacked from the zip, beside it.
    pub fn unpack(zip: &Path, dir: &Path) -> Result<PathBuf, String> {
        let unpacked = dir.join("app");
        let ok = Command::new("/usr/bin/ditto").args(["-x", "-k"]).arg(zip).arg(&unpacked).status().is_ok_and(|s| s.success());
        if !ok {
            return Err("the update didn't unpack".into());
        }
        std::fs::read_dir(&unpacked).map_err(|e| e.to_string())?.flatten().map(|d| d.path()).find(|p| p.extension().is_some_and(|x| x == "app")).ok_or_else(|| "the update holds no app".into())
    }

    pub fn same_signer(app: &Path) -> Result<(), String> {
        same_team(app)
    }

    /// A normal quit must not reopen the app. Exchange in one step before returning
    /// to the OS, so an immediate relaunch sees the new bundle, never a missing one.
    #[cfg(target_os = "macos")]
    pub fn install_on_quit(live: &Path, app: &Path) -> Result<(), String> {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        same_signer(app)?;
        let path = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(|e| e.to_string());
        let (old, new) = (path(live)?, path(app)?);
        // SAFETY: both strings are NUL terminated and live through the call.
        if unsafe { libc::renamex_np(old.as_ptr(), new.as_ptr(), libc::RENAME_SWAP) } != 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        // The old bundle now occupies this version's private staging directory.
        let _ = std::fs::remove_dir_all(app);
        Ok(())
    }

    /// Once this app has quit: the new one moved in where it was, the old one put back if that
    /// fails, and whichever is there opened.
    pub fn swap(live: &Path, app: &Path, _hash: &str) -> Result<(), String> {
        let script = r#"pid=$1; live=$2; new=$3
while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
aside="$live.old-$$"
if mv "$live" "$aside" && mv "$new" "$live"; then rm -rf "$aside"; elif [ -d "$aside" ] && [ ! -e "$live" ]; then mv "$aside" "$live"; fi
xattr -dr com.apple.quarantine "$live" 2>/dev/null
open "$live""#;
        let mut command = Command::new("/bin/sh");
        command
            .args(["-c", script, "switch-update", &std::process::id().to_string()])
            .arg(live)
            .arg(app)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        // Its own group: it outlives the app.
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        command.spawn().map(|_| ()).map_err(|e| e.to_string())
    }

    /// The team a signed app is signed by.
    fn team(app: &std::path::Path) -> Option<String> {
        let out = Command::new("/usr/bin/codesign").args(["-dv", "--verbose=2"]).arg(app).output().ok()?;
        let text = String::from_utf8_lossy(&out.stderr).to_string();
        text.lines().find_map(|l| l.strip_prefix("TeamIdentifier=")).map(str::to_string).filter(|t| t != "not set")
    }

    /// The new app's signature holds, by the running app's team (when it has one).
    fn same_team(app: &std::path::Path) -> Result<(), String> {
        let Some(mine) = bundle().and_then(|b| team(&b)) else { return Ok(()) };
        let ok = Command::new("/usr/bin/codesign").args(["--verify", "--deep", "--strict"]).arg(app).status().is_ok_and(|s| s.success());
        if !ok || team(app).as_deref() != Some(mine.as_str()) {
            return Err("the update isn't signed by this app's team".into());
        }
        Ok(())
    }
}

// Windows' side: `update-windows.json`, the app's folder, its Authenticode signer, and its swap.
#[cfg(windows)]
#[path = "update_windows.rs"]
mod sys;

/// The last version put in, when, how many in a row haven't taken, and whether this one's outcome is
/// still to be seen (`open`, until the next launch).
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Tried {
    hash: String,
    at: f64,
    failed: u32,
    open: bool,
}

base::kept! {
    static TYPED_AT: AtomicU64 = AtomicU64::new(0);
}

/// They typed into a field.
pub fn typed() {
    TYPED_AT.store(now_ms() as u64, Ordering::Relaxed);
}

/// In the middle of something an update would cut off.
fn held(cx: &App) -> bool {
    super::dictation::dictating(cx) || now_ms() - (TYPED_AT.load(Ordering::Relaxed) as f64) < TYPING_MS
}

fn label(version: &str, hash: &str) -> String {
    if version.is_empty() { hash.chars().take(7).collect() } else { version.to_string() }
}

/// This app's own record of the last update it tried.
fn tried_file() -> PathBuf {
    support().join("gpui-update-tried.json")
}

fn tried() -> Option<Tried> {
    std::fs::read_to_string(tried_file()).ok().and_then(|t| serde_json::from_str(&t).ok())
}

fn keep_tried(t: &Tried) {
    let _ = write_atomic(&tried_file(), serde_json::to_string(t).unwrap_or_default().as_bytes(), None);
}

/// At launch: the last one tried is running now, or it didn't take.
fn settle() {
    let Some(t) = tried() else { return };
    if !t.open {
        return;
    }
    let failed = if t.hash == HASH { 0 } else { t.failed + 1 };
    keep_tried(&Tried { open: false, failed, ..t });
}

/// What's downloaded and waiting: its info and the app unpacked from it.
struct Ready {
    info: Info,
    app: PathBuf,
    at: Instant,
}

pub struct Updates {
    pub state: Update,
    ready: Option<Ready>,
    checking: bool,
    /// Asking the core whether they're away.
    asking: bool,
    /// What held it last, said once in the log.
    held_on: String,
}

struct UpdatesHandle(Entity<Updates>);
impl Global for UpdatesHandle {}

/// The entity Settings reads (`state`) and observes.
pub fn entity(cx: &App) -> Entity<Updates> {
    cx.global::<UpdatesHandle>().0.clone()
}

fn state(ready: &Option<Ready>) -> Update {
    Update { current: label(VERSION, HASH), waiting: ready.as_ref().map(|r| label(&r.info.version, &r.info.hash)).unwrap_or_default() }
}

/// Settings hears what's running and what waits.
fn tell(state: &Update, cx: &mut App) {
    cx.set_global(Told { current: state.current.clone(), waiting: state.waiting.clone() });
    cx.refresh_windows();
}

fn report(error: &str) {
    log::warn!("Update check failed: {error}");
}

pub fn start(cx: &mut App) {
    // A quiet copy never updates (or settles what the live app tried).
    if !crate::outbox::quiet() {
        settle();
    }
    let e = cx.new(|_| Updates { state: state(&None), ready: None, checking: false, asking: false, held_on: String::new() });
    cx.observe(&e, |e, cx| {
        let s = e.read(cx).state.clone();
        tell(&s, cx);
    })
    .detach();
    tell(&state(&None), cx);
    cx.set_global(UpdatesHandle(e));
    cx.on_action(|_: &UpdateNow, cx| apply_now(cx));
    // Typing in a field holds a waiting update off.
    cx.observe_keystrokes(|_, window, _| {
        if window.context_stack().iter().any(|c| c.contains(ui_sdk::native::text_field::KEY_CONTEXT)) {
            typed();
        }
    })
    .detach();
    if FEED.is_none() || crate::outbox::quiet() {
        return;
    }
    #[cfg(target_os = "macos")]
    cx.on_app_quit(|cx| {
        if entity(cx).read(cx).ready.is_some() && local().auto_update {
            put_in(Apply::OnQuit, cx);
        }
        async {}
    })
    .detach();
    #[cfg(windows)]
    sys::sweep_later();
    cx.spawn(async move |cx| {
        loop {
            check_quietly(cx);
            cx.background_executor().timer(CHECK_EVERY).await;
        }
    })
    .detach();
    // A waiting update goes in once they're away.
    cx.spawn(async move |cx| {
        loop {
            cx.background_executor().timer(AWAY_EVERY).await;
            let _ = cx.update(|cx| {
                if entity(cx).read(cx).ready.is_some() {
                    apply(cx);
                }
            });
        }
    })
    .detach();
}

/// The window came forward (`true`) or went back: a check, and maybe the waiting one goes in.
pub fn focus(_on: bool, cx: &mut App) {
    if FEED.is_some() && !crate::outbox::quiet() {
        cx.spawn(async move |cx| check_quietly(cx)).detach();
    }
}

fn check_quietly(cx: &mut AsyncApp) {
    let _ = cx.update(check);
}

fn check(cx: &mut App) {
    let e = entity(cx);
    // One waiting goes in once they're away, and the feed is still asked: a newer one takes its
    // place, so a version waiting for hours never goes in after the feed has moved past it.
    let waiting = e.read(cx).ready.as_ref().map(|r| (r.info.hash.clone(), r.at));
    if waiting.is_some() {
        apply(cx);
    }
    let Some(feed) = FEED else { return };
    if e.read(cx).checking {
        return;
    }
    e.update(cx, |u, _| u.checking = true);
    let net = cx.global::<Net>().clone();
    let feed = feed.trim_end_matches('/').to_string();
    let have = waiting.as_ref().map(|(h, _)| h.clone());
    let job = net.rt.spawn(async move { fetch(&feed, have.as_deref()).await });
    cx.spawn(async move |cx| {
        let got = job.await.unwrap_or_else(|e| Err(e.to_string()));
        let _ = cx.update(|cx| {
            let e = entity(cx);
            e.update(cx, |u, cx| {
                u.checking = false;
                match got {
                    Ok(Some(mut r)) => {
                        // A newer one in place of the one waiting keeps its wait (HOLD_MAX from the
                        // first), and the one it replaces goes from the disk.
                        if let Some(old) = u.ready.take() {
                            r.at = old.at;
                            let _ = std::fs::remove_dir_all(version_dir(&old.info.hash));
                        }
                        u.ready = Some(r);
                        u.state = state(&u.ready);
                        cx.notify();
                    }
                    Ok(None) => {}
                    Err(error) => report(&error),
                }
            });
            if e.read(cx).ready.is_some() {
                apply(cx);
            }
        });
    })
    .detach();
}

/// The feed's newest, downloaded, checked and unpacked; None when there's none to have.
/// Where a version's download is unpacked (its app, on a Mac).
fn version_dir(hash: &str) -> PathBuf {
    support().join("updates").join(hash.get(..12).unwrap_or(hash))
}

/// `waiting`: the hash of the one downloaded and waiting, never fetched again.
async fn fetch(feed: &str, waiting: Option<&str>) -> Result<Option<Ready>, String> {
    let http = reqwest::Client::builder().connect_timeout(Duration::from_secs(10)).build().map_err(|e| e.to_string())?;
    let info: Info = http.get(format!("{feed}/{}", sys::MANIFEST)).send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
    if info.hash.is_empty() || info.hash == HASH || info.version == VERSION || waiting == Some(info.hash.as_str()) {
        return Ok(None);
    }
    verified(&info)?;
    // One tried already isn't fetched again.
    if tried().is_some_and(|t| t.hash == info.hash) {
        return Ok(None);
    }
    // Each version in its own folder, so the one waiting stays whole until this one replaces it.
    let dir = version_dir(&info.hash);
    // What an older build left there, all in one folder.
    let _ = std::fs::remove_dir_all(support().join("updates").join("app"));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let url = if info.url.contains("://") { info.url.clone() } else { format!("{feed}/{}", info.url) };
    let mut res = http.get(url).send().await.map_err(|e| e.to_string())?.error_for_status().map_err(|e| e.to_string())?;
    let zip = dir.join("update.zip");
    let mut file = std::fs::File::create(&zip).map_err(|e| e.to_string())?;
    let mut sum = Sha256::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        sum.update(&chunk);
        std::io::Write::write_all(&mut file, &chunk).map_err(|e| e.to_string())?;
    }
    drop(file);
    let got = sum.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>();
    if !got.eq_ignore_ascii_case(&info.sha256) {
        return Err("the update's checksum doesn't match".into());
    }
    let app = sys::unpack(&zip, &dir);
    let _ = std::fs::remove_file(&zip);
    let app = app?;
    sys::same_signer(&app)?;
    Ok(Some(Ready { info, app, at: Instant::now() }))
}

fn apply(cx: &mut App) {
    let e = entity(cx);
    let Some(at) = e.read(cx).ready.as_ref().map(|r| r.at) else { return };
    if held(cx) || !local().auto_update {
        let on = if held(cx) { "they're typing or dictating" } else { "updates are manual" };
        if e.read(cx).held_on != on {
            log::info!("Update holds: {on}");
            e.update(cx, |u, _| u.held_on = on.to_string());
        }
        return;
    }
    if at.elapsed() >= HOLD_MAX {
        log::info!("Update goes: waited {} min, the most it waits", at.elapsed().as_secs() / 60);
        put_in(Apply::Quiet, cx);
        return;
    }
    if e.read(cx).asking {
        return;
    }
    e.update(cx, |u, _| u.asking = true);
    let net = cx.global::<Net>().clone();
    let rx = net.page("present", serde_json::json!({}));
    // A page waits for the link: unlinked, it's no answer.
    let job = net.rt.spawn(async move { tokio::time::timeout(ASK_FOR, rx).await });
    cx.spawn(async move |cx| {
        // What holds it ("" when they're away); a core that doesn't answer holds it.
        let on = match job.await {
            Ok(Ok(Ok(Ok(v)))) => v["on"].as_str().unwrap_or("the core's answer").to_string(),
            Ok(Ok(Ok(Err(e)))) => format!("the core: {e}"),
            _ => "the core didn't answer".to_string(),
        };
        let _ = cx.update(|cx| {
            let e = entity(cx);
            let said = e.read(cx).held_on.clone();
            e.update(cx, |u, _| {
                u.asking = false;
                u.held_on = on.clone();
            });
            if !on.is_empty() {
                if said != on {
                    log::info!("Update holds while they use Switch: {on}");
                }
                return;
            }
            if e.read(cx).ready.is_some() && !held(cx) && local().auto_update {
                log::info!("Update goes: they're away");
                put_in(Apply::Quiet, cx);
            }
        });
    })
    .detach();
}

enum Apply {
    Quiet,
    Restart,
    #[cfg(target_os = "macos")]
    OnQuit,
}

/// Use the same retry record for all three paths. A restart already queued
/// its own swap, so the quit callback must not exchange that bundle again.
fn put_in(mode: Apply, cx: &mut App) {
    let asked = matches!(mode, Apply::Restart);
    let e = entity(cx);
    let Some((want, app)) = e.read(cx).ready.as_ref().map(|r| (r.info.clone(), r.app.clone())) else { return };
    let drop_ready = |cx: &mut App| {
        e.update(cx, |u, cx| {
            u.ready = None;
            u.state = state(&None);
            cx.notify();
        })
    };
    if want.hash.is_empty() || want.hash == HASH || want.version == VERSION {
        drop_ready(cx);
        return;
    }
    let t = tried();
    let wait = match &t {
        Some(t) if t.failed > 0 => (BACKOFF_MS * 2f64.powi(t.failed as i32 - 1)).min(BACKOFF_MAX_MS),
        _ => 0.,
    };
    if !asked && t.as_ref().is_some_and(|t| t.hash == want.hash) {
        // Tried and it didn't take: what's checked next may be newer.
        drop_ready(cx);
        return;
    }
    if !asked && t.as_ref().is_some_and(|t| now_ms() < t.at + wait) {
        return;
    }
    let Some(live) = sys::live() else { return };
    let attempt = Tried { hash: want.hash.clone(), at: now_ms(), failed: t.map(|t| t.failed).unwrap_or(0), open: true };
    #[cfg(target_os = "macos")]
    if matches!(mode, Apply::OnQuit) {
        match sys::install_on_quit(&live, &app) {
            Ok(()) => keep_tried(&attempt),
            Err(e) => report(&e),
        }
        return;
    }
    keep_tried(&attempt);
    let spawned = sys::swap(&live, &app, &want.hash);
    match spawned {
        Ok(()) => {
            drop_ready(cx);
            cx.quit();
        }
        Err(e) => report(&e),
    }
}

/// What Settings asks: the waiting update applied now.
pub fn apply_now(cx: &mut App) {
    if entity(cx).read(cx).ready.is_some() && !crate::outbox::quiet() {
        put_in(Apply::Restart, cx);
    }
}

#[cfg(windows)]
pub use sys::headless;

#[cfg(not(windows))]
/// `--update`, without a window: the feed's newest fetched, checked and put in where this app is,
/// then the core it carries (platform::standalone). Answers what it did.
pub fn headless() -> Result<String, String> {
    let feed = FEED.ok_or("this build has no feed")?.trim_end_matches('/').to_string();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    let Some(ready) = rt.block_on(fetch(&feed, None))? else { return Ok(format!("{} is the newest", label(VERSION, HASH))) };
    let live = sys::live().ok_or("not in an app")?;
    let aside = live.with_extension(format!("old-{}", std::process::id()));
    std::fs::rename(&live, &aside).map_err(|e| e.to_string())?;
    if let Err(e) = std::fs::rename(&ready.app, &live) {
        let _ = std::fs::rename(&aside, &live);
        return Err(e.to_string());
    }
    let _ = std::fs::remove_dir_all(&aside);
    let _ = Command::new("/usr/bin/xattr").args(["-dr", "com.apple.quarantine"]).arg(&live).status();
    // The new app's own binary puts its core in.
    let core = Command::new(live.join("Contents/MacOS/switch-gpui")).arg("--install-core").status().map_err(|e| e.to_string())?;
    let put = label(&ready.info.version, &ready.info.hash);
    if core.success() { Ok(format!("{put} put in; core serving")) } else { Err(format!("{put} put in; its core didn't start")) }
}
