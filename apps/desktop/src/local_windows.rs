//! What's this PC's own on Windows (local.rs is the Mac's): launching at login, as the user's Run
//! entry that opens the app (Settings > Apps > Startup lists it, and can turn it off there), and
//! whether updates go in by themselves (a file beside the app's other state, as on the Mac).

use std::path::PathBuf;

/// This PC's own settings, and what went wrong setting them.
#[derive(Clone, Debug, Default)]
pub struct Local {
    pub login: bool,
    pub auto_update: bool,
    pub error: Option<String>,
}

const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// Where Settings' Startup page keeps an entry it turned off.
const APPROVED: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

/// The Run entry's name: the app's id, so a test build beside the live one has its own.
fn entry() -> String {
    crate::platform::helpers::ID.clone()
}

fn file() -> PathBuf {
    crate::platform::helpers::support().join("local.json")
}

/// The command the entry runs: this app.
fn command() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    Some(format!("\"{}\"", exe.to_string_lossy()))
}

fn run_key() -> windows_registry::Result<windows_registry::Key> {
    windows_registry::CURRENT_USER.create(RUN)
}

/// The entry is there, opens this app, and Startup hasn't turned it off.
fn registered() -> bool {
    let Ok(key) = windows_registry::CURRENT_USER.open(RUN) else { return false };
    let Ok(set) = key.get_string(entry()) else { return false };
    if command().is_some_and(|c| !c.eq_ignore_ascii_case(&set)) {
        return false;
    }
    // Startup's switch: an entry it turned off is marked with an odd first byte (3), on with 2.
    let off = windows_registry::CURRENT_USER.open(APPROVED).ok().and_then(|k| k.get_value(entry()).ok()).is_some_and(|v| v.first().is_some_and(|b| b & 1 == 1));
    !off
}

fn auto_update() -> bool {
    std::fs::read(file()).ok().and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok()).is_none_or(|v| v.get("autoUpdate") != Some(&serde_json::Value::Bool(false)))
}

pub fn local() -> Local {
    Local { login: registered(), auto_update: auto_update(), error: None }
}

/// Sets what's given; what isn't stays. Answers what it now is.
pub fn set_local(login: Option<bool>, auto: Option<bool>) -> Local {
    // A quiet copy touches neither the live login entry nor its settings.
    if crate::outbox::quiet() {
        return local();
    }
    let done = (|| -> Result<(), String> {
        match login {
            Some(true) => {
                let command = command().ok_or("Can't find this app to open at login.")?;
                run_key().and_then(|k| k.set_string(entry(), &command)).map_err(|e| format!("Windows didn't take the login entry ({e}). Try again in General settings."))?;
                // On again here is on again in Startup too.
                if let Ok(k) = windows_registry::CURRENT_USER.options().read().write().open(APPROVED) {
                    let _ = k.remove_value(entry());
                }
                if !registered() {
                    return Err("Windows didn't register the login entry. Try again in General settings.".into());
                }
            }
            Some(false) => {
                if let Ok(k) = windows_registry::CURRENT_USER.options().read().write().open(RUN) {
                    let _ = k.remove_value(entry());
                }
            }
            None => {}
        }
        if let Some(a) = auto {
            crate::platform::helpers::write_atomic(&file(), serde_json::json!({ "autoUpdate": a }).to_string().as_bytes(), None).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    let mut now = local();
    if let Err(e) = done {
        now.error = Some(if e.is_empty() { "Could not save this PC's settings. Try again.".into() } else { e });
    }
    now
}
