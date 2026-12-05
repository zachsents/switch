//! The program in front in a Windows terminal and the folder it's in. A ConPTY has no process
//! group to ask, so the program in front is the shell's newest descendant (what was run last and
//! still runs: `vim`, `python`, `ssh`), else the shell itself; its folder is read from its process
//! parameters, as Process Explorer reads it.

use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::PathBuf;

use windows_sys::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::Debug::ReadProcessMemory;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS};
use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_BASIC_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_QUERY_INFORMATION, PROCESS_VM_READ};

/// What hosts the console, never the program in front.
const HOSTS: [&str; 2] = ["conhost.exe", "openconsole.exe"];

struct Proc {
    parent: u32,
    name: String,
}

fn processes() -> HashMap<u32, Proc> {
    let mut out = HashMap::new();
    // SAFETY: a snapshot walked with a sized entry, then closed.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap, &mut e) != 0;
        while ok {
            let len = e.szExeFile.iter().position(|c| *c == 0).unwrap_or(e.szExeFile.len());
            let name = String::from_utf16_lossy(&e.szExeFile[..len]);
            out.insert(e.th32ProcessID, Proc { parent: e.th32ParentProcessID, name });
            ok = Process32NextW(snap, &mut e) != 0;
        }
        CloseHandle(snap);
    }
    out
}

struct Handle(HANDLE);

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: opened by OpenProcess.
        unsafe { CloseHandle(self.0) };
    }
}

fn open(pid: u32, access: u32) -> Option<Handle> {
    // SAFETY: a pid may be gone; a null handle is answered None.
    let h = unsafe { OpenProcess(access, 0, pid) };
    (!h.is_null()).then_some(Handle(h))
}

/// When a process started, to tell the newest of several.
fn started(pid: u32) -> u64 {
    let Some(h) = open(pid, PROCESS_QUERY_LIMITED_INFORMATION) else { return 0 };
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut c, mut e, mut k, mut u) = (zero, zero, zero, zero);
    // SAFETY: a live handle and four times to write.
    if unsafe { GetProcessTimes(h.0, &mut c, &mut e, &mut k, &mut u) } == 0 {
        return 0;
    }
    (u64::from(c.dwHighDateTime) << 32) | u64::from(c.dwLowDateTime)
}

/// The process in front under the shell: its newest descendant, following the newest child down.
pub fn front(shell: u32) -> Option<(u32, String)> {
    let all = processes();
    let shell_name = all.get(&shell)?.name.clone();
    let mut at = (shell, shell_name);
    loop {
        let newest = all
            .iter()
            .filter(|(pid, p)| p.parent == at.0 && **pid != at.0 && !HOSTS.contains(&p.name.to_lowercase().as_str()))
            .max_by_key(|(pid, _)| started(**pid));
        match newest {
            Some((pid, p)) => at = (*pid, p.name.clone()),
            None => break,
        }
    }
    Some(at)
}

/// A program's name as a terminal's list shows it: `vim`, not `vim.exe`.
pub fn shown(name: &str) -> String {
    let lower = name.to_lowercase();
    match lower.strip_suffix(".exe") {
        Some(_) => name[..name.len() - 4].to_string(),
        None => name.to_string(),
    }
}

fn read<T: Copy>(h: HANDLE, at: usize) -> Option<T> {
    let mut out = std::mem::MaybeUninit::<T>::uninit();
    let mut got = 0usize;
    // SAFETY: reads size_of::<T> bytes of another process into `out`; used only once fully read.
    let ok = unsafe { ReadProcessMemory(h, at as *const _, out.as_mut_ptr().cast(), std::mem::size_of::<T>(), &mut got) };
    (ok != 0 && got == std::mem::size_of::<T>()).then(|| unsafe { out.assume_init() })
}

/// The folder a process is in: its PEB's process parameters' current directory (64-bit layout:
/// the parameters at PEB+0x20, the directory's UNICODE_STRING at +0x38).
pub fn cwd(pid: u32) -> Option<PathBuf> {
    let h = open(pid, PROCESS_QUERY_INFORMATION | PROCESS_VM_READ)?;
    // SAFETY: a zeroed PROCESS_BASIC_INFORMATION of its size, filled by the call.
    let peb = unsafe {
        let mut info: PROCESS_BASIC_INFORMATION = std::mem::zeroed();
        let mut len = 0u32;
        let status = NtQueryInformationProcess(h.0, ProcessBasicInformation, (&mut info as *mut PROCESS_BASIC_INFORMATION).cast(), std::mem::size_of::<PROCESS_BASIC_INFORMATION>() as u32, &mut len);
        if status != 0 || info.PebBaseAddress.is_null() {
            return None;
        }
        info.PebBaseAddress as usize
    };
    let params: usize = read(h.0, peb + 0x20)?;
    let length: u16 = read(h.0, params + 0x38)?;
    let buffer: usize = read(h.0, params + 0x40)?;
    if length == 0 || buffer == 0 {
        return None;
    }
    let mut wide = vec![0u16; length as usize / 2];
    let mut got = 0usize;
    // SAFETY: reads `length` bytes of the directory's text into `wide`, which holds that many.
    let ok = unsafe { ReadProcessMemory(h.0, buffer as *const _, wide.as_mut_ptr().cast(), length as usize, &mut got) };
    if ok == 0 || got != length as usize {
        return None;
    }
    let path = PathBuf::from(OsString::from_wide(&wide));
    // Its folder keeps a trailing backslash ("C:\Users\me\"), but a drive's root keeps its own.
    let s = path.to_string_lossy();
    if s.len() > 3 && s.ends_with('\\') { Some(PathBuf::from(&s[..s.len() - 1])) } else { Some(path) }
}
