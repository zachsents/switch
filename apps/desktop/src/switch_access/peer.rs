//! Mutual authentication of a connected local socket. The identity comes from
//! the kernel's audit token (never a PID, path or a bundle id from the wire).
use serde_json::Value;
use std::{
    os::unix::{fs::MetadataExt, io::RawFd},
    path::PathBuf,
};

pub fn folder() -> Option<PathBuf> {
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".switch"))
}
pub fn policy() -> Option<Value> {
    let path = folder()?.join("switch-access.json");
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let m = f.metadata().ok()?;
    if !m.is_file()
        || m.len() > 65536
        || m.mode() & 0o077 != 0
        || m.uid() != unsafe { libc::geteuid() }
    {
        return None;
    }
    serde_json::from_reader(f).ok()
}
use std::os::unix::fs::OpenOptionsExt;

#[cfg(not(target_os = "macos"))]
pub fn accepts(_: RawFd, _: &str, _: &str) -> bool {
    false
}

#[cfg(target_os = "macos")]
pub fn accepts(fd: RawFd, team: &str, bundle: &str) -> bool {
    use std::ptr::null;
    type Ptr = *const std::ffi::c_void;
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(p: Ptr);
        fn CFStringCreateWithBytes(
            a: Ptr,
            b: *const u8,
            n: isize,
            encoding: u32,
            external: u8,
        ) -> Ptr;
        fn CFDataCreate(a: Ptr, b: *const u8, n: isize) -> Ptr;
        fn CFDictionaryCreate(
            a: Ptr,
            k: *const Ptr,
            v: *const Ptr,
            n: isize,
            kc: Ptr,
            vc: Ptr,
        ) -> Ptr;
    }
    #[link(name = "Security", kind = "framework")]
    unsafe extern "C" {
        static kSecGuestAttributeAudit: Ptr;
        fn SecCodeCopyGuestWithAttributes(
            host: Ptr,
            attributes: Ptr,
            flags: u32,
            out: *mut Ptr,
        ) -> i32;
        fn SecRequirementCreateWithString(text: Ptr, flags: u32, out: *mut Ptr) -> i32;
        fn SecCodeCheckValidity(code: Ptr, flags: u32, requirement: Ptr) -> i32;
    }
    struct Owned(Ptr);
    impl Drop for Owned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) }
            }
        }
    }
    if team.len() != 10
        || !team.bytes().all(|b| b.is_ascii_alphanumeric())
        || bundle.is_empty()
        || !bundle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return false;
    }
    let rule = format!(
        r#"anchor apple generic and certificate leaf[subject.OU] = "{team}" and identifier "{bundle}""#
    );
    let mut token = [0u32; 8];
    let mut len = std::mem::size_of_val(&token) as libc::socklen_t;
    // All CF Create/Copy objects live until after the validity check. The
    // dictionary borrows the constant key and the owned token data.
    unsafe {
        if libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERTOKEN,
            token.as_mut_ptr().cast(),
            &mut len,
        ) != 0
            || len != 32
            || token[1] != libc::geteuid()
        {
            return false;
        }
        let data = Owned(CFDataCreate(null(), token.as_ptr().cast(), len as isize));
        if data.0.is_null() {
            return false;
        }
        let attrs = Owned(CFDictionaryCreate(
            null(),
            &kSecGuestAttributeAudit,
            &data.0,
            1,
            null(),
            null(),
        ));
        let mut code = Owned(null());
        if attrs.0.is_null()
            || SecCodeCopyGuestWithAttributes(null(), attrs.0, 0, &mut code.0) != 0
            || code.0.is_null()
        {
            return false;
        }
        let text = Owned(CFStringCreateWithBytes(
            null(),
            rule.as_ptr(),
            rule.len() as isize,
            0x08000100,
            0,
        ));
        let mut req = Owned(null());
        !text.0.is_null()
            && SecRequirementCreateWithString(text.0, 0, &mut req.0) == 0
            && !req.0.is_null()
            && SecCodeCheckValidity(code.0, 0, req.0) == 0
    }
}
