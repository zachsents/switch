//! The app's native parts, as the desktop's `src/native/build.sh` builds them: the dictation and
//! Quick Look helpers (Swift, with the Command Line Tools' swiftc; SpeechAnalyzer is macOS 26's),
//! each left beside the app's binary in the target folder, where a run from there finds it and
//! scripts/bundle.sh puts it in the app; and the window's picture (`native/snapshot.m`), compiled
//! into the app.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        windows_resources();
        return;
    }
    // The Swift helpers and the Objective-C snapshot are macOS's; elsewhere there's nothing to build.
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    swift("dictation", "switch-dictation", true);
    swift("quicklook", "switch-quicklook", false);
    println!("cargo::rerun-if-changed=native/snapshot.m");
    println!("cargo::rerun-if-changed=native/location.m");
    println!("cargo::rustc-link-lib=framework=CoreLocation");
    cc::Build::new().file("native/snapshot.m").file("native/location.m").flag("-fobjc-arc").flag("-fmodules").compile("switch_snapshot");
    println!("cargo::rustc-link-lib=framework=AppKit");
    println!("cargo::rustc-link-lib=framework=WebKit");
}

fn swift(source: &str, name: &str, library: bool) {
    println!("cargo::rerun-if-changed=native/{source}.swift");
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    let helper = out.join(name);
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").expect("cargo sets the target").as_str() {
        "aarch64" => "arm64".to_string(),
        other => other.to_string(),
    };
    let mut c = Command::new("xcrun");
    c.args(["swiftc", "-O"]);
    if library {
        c.arg("-parse-as-library");
    }
    let built = c
        .args(["-target", &format!("{arch}-apple-macos26.0"), "-o"])
        .arg(&helper)
        .arg(format!("native/{source}.swift"))
        .status()
        .expect("xcrun runs (install the Command Line Tools: xcode-select --install)");
    assert!(built.success(), "swiftc couldn't build native/{source}.swift");
    // Beside the app, in <target>/<profile>: OUT_DIR is <target>/<profile>/build/<crate>-<hash>/out,
    // or <target>/<profile>/build/<crate>/<hash>/out in Cargo's newer layout.
    if let Some(profile) = out.ancestors().find(|d| d.file_name().is_some_and(|n| n == "build")).and_then(Path::parent) {
        let beside = profile.join(name);
        let partial = profile.join(format!("{name}.partial"));
        fs::copy(&helper, &partial).and_then(|_| fs::rename(&partial, &beside)).expect("the helper copies beside the app");
    }
}

/// The exe's identity on Windows, as bundle.sh's Info.plist is the Mac's: the app's icon (the one
/// gpui gives its windows and the taskbar, resource 1) and its name and version (SWITCH_APP_NAME,
/// SWITCH_APP_VERSION), which Explorer, Task Manager and the uninstaller show. (Its manifest is
/// gpui's own.) With rc.exe on Windows, llvm-rc elsewhere (cargo-xwin).
fn windows_resources() {
    for var in ["SWITCH_APP_NAME", "SWITCH_APP_VERSION", "SWITCH_BUILD_HASH"] {
        println!("cargo::rerun-if-env-changed={var}");
    }
    println!("cargo::rerun-if-changed=windows/icon.ico");
    let here = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets the manifest dir"));
    let path = |p: &str| here.join(p).to_string_lossy().replace('\\', "\\\\");
    let name = env::var("SWITCH_APP_NAME").ok().filter(|n| !n.is_empty()).unwrap_or_else(|| "Switch GPUI".into());
    let version = env::var("SWITCH_APP_VERSION").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "0.0.1".into());
    let hash: String = env::var("SWITCH_BUILD_HASH").unwrap_or_default().chars().take(12).collect();
    let mut parts = version.split(['.', '-', '+']).map(|p| p.parse::<u16>().unwrap_or(0)).chain(std::iter::repeat(0));
    let numbers = (0..4).map(|_| parts.next().unwrap_or(0).to_string()).collect::<Vec<_>>().join(",");
    let product = if hash.is_empty() { version.clone() } else { format!("{version} ({hash})") };
    let quoted = |s: &str| s.replace('"', "\"\"");
    let rc = format!(
        r#"#pragma code_page(65001)
1 ICON "{icon}"

1 VERSIONINFO
FILEVERSION {numbers}
PRODUCTVERSION {numbers}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS 0x40004L
FILETYPE 0x1L
FILESUBTYPE 0x0L
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "040904b0"
        BEGIN
            VALUE "CompanyName", "{name}\0"
            VALUE "FileDescription", "{name}\0"
            VALUE "FileVersion", "{version}\0"
            VALUE "InternalName", "{name}\0"
            VALUE "OriginalFilename", "{name}.exe\0"
            VALUE "ProductName", "{name}\0"
            VALUE "ProductVersion", "{product}\0"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0409, 1200
    END
END
"#,
        icon = path("windows/icon.ico"),
        name = quoted(&name),
        version = quoted(&version),
        product = quoted(&product),
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    let file = out.join("switch.rc");
    fs::write(&file, rc).expect("the resource script writes");
    embed_resource::compile(&file, embed_resource::NONE).manifest_required().expect("the exe's resources compile");
}
