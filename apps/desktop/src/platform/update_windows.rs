//! Updates' Windows side (update.rs is the rest): the release's `update-windows.json`, its zip (the
//! app's folder: `Switch.exe`, the core it carries in `core\`), unpacked beside the installed
//! folder (`<folder>.update`, on the same drive, so it moves in by a rename), the new exe's
//! Authenticode signer checked against the running one's, and the swap.
//!
//! A running exe can't be replaced, so a small PowerShell script does it once the app has quit:
//! the folder moved aside (`<folder>.old`), the new one moved in (the uninstaller carried over), the
//! new app opened, and kept only once it's up (its record of this try closed, update.rs's
//! `settle`) within two minutes; otherwise it's stopped and the old folder put back and opened. The
//! old app then counts the try as failed and doesn't take that version again.

use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::super::helpers::support;
use super::{FEED, HASH, VERSION, fetch, label, tried_file};

pub const MANIFEST: &str = "update-windows.json";
/// The words the feed's key signs first: Windows' own, so a Mac's update.json can't pass for one.
pub const SIGNED: &str = "switch-update-windows";

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_BREAKAWAY_FROM_JOB: u32 = 0x0100_0000;

/// The app's folder: where its exe is.
pub fn live() -> Option<PathBuf> {
    std::env::current_exe().ok()?.parent().map(Path::to_path_buf)
}

fn exe_name() -> Option<std::ffi::OsString> {
    std::env::current_exe().ok()?.file_name().map(|n| n.to_os_string())
}

/// Beside the folder, with `ext`: `Switch.update`, `Switch.old`.
fn beside(live: &Path, ext: &str) -> PathBuf {
    let name = live.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "Switch".into());
    live.with_file_name(format!("{name}.{ext}"))
}

pub fn staged(_dir: &Path) -> Result<PathBuf, String> {
    let live = live().ok_or("can't find the app's folder")?;
    Ok(beside(&live, "update"))
}

/// The app's folder unpacked from the zip, beside the installed one.
pub fn unpack(zip: &Path, _dir: &Path) -> Result<PathBuf, String> {
    let to = staged(_dir)?;
    let _ = std::fs::remove_dir_all(&to);
    let file = std::fs::File::open(zip).map_err(|e| e.to_string())?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("the update didn't unpack ({e})"))?;
    if let Err(e) = archive.extract(&to) {
        let _ = std::fs::remove_dir_all(&to);
        return Err(format!("the update didn't unpack ({e})"));
    }
    let exe = exe_name().ok_or("can't find the app's exe")?;
    if !to.join(&exe).is_file() {
        let _ = std::fs::remove_dir_all(&to);
        return Err("the update holds no app".into());
    }
    Ok(to)
}

fn powershell() -> Command {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let mut c = Command::new(Path::new(&root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe"));
    c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass"]);
    c
}

/// An exe's Authenticode signature: whether it holds (`Valid`), and its signer's subject.
fn signer(exe: &Path) -> Option<(bool, String)> {
    let out = powershell()
        .args(["-Command", "$s = Get-AuthenticodeSignature -LiteralPath $env:SWITCH_SIGNED; \"$($s.Status)\"; \"$($s.SignerCertificate.Subject)\""])
        .env("SWITCH_SIGNED", exe)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let mut lines = text.lines().map(str::trim);
    let status = lines.next()?.to_string();
    let subject = lines.next().unwrap_or_default().to_string();
    Some((status == "Valid", subject))
}

/// The new exe's signature holds, by the running app's signer (when it has one).
pub fn same_signer(app: &Path) -> Result<(), String> {
    let mine = std::env::current_exe().ok().and_then(|e| signer(&e));
    let Some((true, mine)) = mine.filter(|(_, s)| !s.is_empty()) else { return Ok(()) };
    let exe = app.join(exe_name().ok_or("can't find the app's exe")?);
    match signer(&exe) {
        Some((true, theirs)) if theirs == mine => Ok(()),
        _ => {
            let _ = std::fs::remove_dir_all(app);
            Err("the update isn't signed by this app's publisher".into())
        }
    }
}

/// The script that swaps the folders once the app has quit (see the module's doc).
const SCRIPT: &str = r#"param([int]$Old, [string]$Live, [string]$New, [string]$Exe, [string]$Tried, [string]$Hash, [string]$Log, [switch]$Headless)
function Say($m) { Add-Content -LiteralPath $Log -Value ("{0:u} {1}" -f (Get-Date), $m) }
function Shift($from, $to) {
  for ($i = 0; $i -lt 50; $i++) { try { Move-Item -LiteralPath $from -Destination $to -ErrorAction Stop; return $true } catch { Start-Sleep -Milliseconds 200 } }
  Say "couldn't move $from to $to ($($Error[0]))"; return $false
}
function Remove-Dir($dir) {
  for ($i = 0; $i -lt 50; $i++) { if (-not (Test-Path -LiteralPath $dir)) { return }; Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 200 }
}
function Stop-From($dir) {
  Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
}
$aside = "$Live.old"
Wait-Process -Id $Old -Timeout 60 -ErrorAction SilentlyContinue
Stop-Process -Id $Old -Force -ErrorAction SilentlyContinue
Say "putting in $Hash"
Remove-Dir $aside
# The uninstaller stays with the app.
Get-ChildItem -LiteralPath $Live -Filter 'unins*' -File -ErrorAction SilentlyContinue | Copy-Item -Destination $New -Force
if (-not (Shift $Live $aside)) { if (-not $Headless) { Start-Process -FilePath (Join-Path $Live $Exe) }; exit 1 }
if (-not (Shift $New $Live)) {
  Shift $aside $Live | Out-Null
  if (-not $Headless) { Start-Process -FilePath (Join-Path $Live $Exe) }
  exit 1
}
if ($Headless) {
  Remove-Dir $aside
  & (Join-Path $Live $Exe) --install-core | Out-Null
  Say "in, without a window"
  exit 0
}
$p = Start-Process -FilePath (Join-Path $Live $Exe) -PassThru
$until = (Get-Date).AddMinutes(2)
while ((Get-Date) -lt $until) {
  Start-Sleep -Milliseconds 500
  try {
    $t = Get-Content -LiteralPath $Tried -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($t.hash -eq $Hash -and -not $t.open) { Remove-Dir $aside; Say "in"; exit 0 }
  } catch {}
  if ($p.HasExited) { break }
}
Say "the new app didn't start: the old one put back"
Stop-From $Live
Remove-Dir $Live
if (Shift $aside $Live) { Start-Process -FilePath (Join-Path $Live $Exe) }
exit 1
"#;

fn spawn_swap(live: &Path, new: &Path, hash: &str, headless: bool) -> Result<(), String> {
    let exe = exe_name().ok_or("can't find the app's exe")?;
    let script = std::env::temp_dir().join(format!("switch-update-{}.ps1", std::process::id()));
    std::fs::write(&script, SCRIPT).map_err(|e| e.to_string())?;
    let log = support().join("update-swap.log");
    let mut c = powershell();
    c.args(["-WindowStyle", "Hidden", "-File"])
        .arg(&script)
        .arg("-Old")
        .arg(std::process::id().to_string())
        .arg("-Live")
        .arg(live)
        .arg("-New")
        .arg(new)
        .arg("-Exe")
        .arg(&exe)
        .arg("-Tried")
        .arg(tried_file())
        .arg("-Hash")
        .arg(hash)
        .arg("-Log")
        .arg(&log);
    if headless {
        c.arg("-Headless");
    }
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    // It outlives the app: out of any job the app runs in, when that job lets it go.
    c.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_BREAKAWAY_FROM_JOB);
    if c.spawn().is_ok() {
        return Ok(());
    }
    c.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    c.spawn().map(|_| ()).map_err(|e| format!("the update's swap didn't start ({e})"))
}

/// Once this app has quit: the new folder moved in where it was, opened, and the old one put back
/// if it doesn't start.
pub fn swap(live: &Path, app: &Path, hash: &str) -> Result<(), String> {
    spawn_swap(live, app, hash, false)
}

/// `--update`, without a window: the feed's newest fetched and checked here, and put in once this
/// exits (a running exe can't be replaced), then the core it carries.
pub fn headless() -> Result<String, String> {
    let feed = FEED.as_deref().ok_or("this build has no feed")?.trim_end_matches('/').to_string();
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    let Some(ready) = rt.block_on(fetch(&feed, None))? else { return Ok(format!("{} is the newest", label(&VERSION, HASH))) };
    let live = live().ok_or("not in an app")?;
    spawn_swap(&live, &ready.app, &ready.info.hash, true)?;
    Ok(format!("{} goes in as this exits; then its core", label(&ready.info.version, &ready.info.hash)))
}

/// What a swap left aside (`<folder>.old`), removed once this app has been up a while, past the
/// swap's two minutes: the script removes it, but PowerShell can't when the core's packages nest
/// past Windows' 260 characters; Rust's own removal can.
pub fn sweep_later() {
    let Some(live) = live() else { return };
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(5 * 60));
        let old = beside(&live, "old");
        if old.exists() {
            let _ = std::fs::remove_dir_all(&old);
        }
    });
}

