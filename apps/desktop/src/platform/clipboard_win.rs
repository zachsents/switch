//! `pasteboard` on Windows: a chat's file handed on through the clipboard (Copy, Copy Image) or
//! Windows' share window, and files read back from the clipboard for a paste. A picture goes as
//! itself (PNG) and as a DIB beside it, so it pastes into Paint, Teams, Slack or a browser alike,
//! and as the file too, so Explorer pastes it; any other file goes as the file, as Explorer's Copy
//! puts it.

use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};

use windows_sys::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, POINT};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GHND, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock};
use windows_sys::Win32::System::Ole::{CF_DIB, CF_DIBV5, CF_HDROP, CF_UNICODETEXT};
use windows_sys::Win32::UI::Shell::{DROPFILES, DragQueryFileW, HDROP};
use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetForegroundWindow};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn format(name: &str) -> u32 {
    // SAFETY: a nul-terminated name; the same name always answers the same format.
    unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) }
}

/// The clipboard, open for as long as this lives. It's opened for the window in front (none is
/// fine); another app holding it a moment is waited for, a little.
struct Open;

impl Open {
    fn new() -> Option<Self> {
        for _ in 0..10 {
            // SAFETY: any window or none may own the clipboard while it's open.
            if unsafe { OpenClipboard(GetForegroundWindow()) } != 0 {
                return Some(Open);
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        None
    }
}

impl Drop for Open {
    fn drop(&mut self) {
        // SAFETY: opened by `new`.
        unsafe { CloseClipboard() };
    }
}

/// Bytes in a movable global block, as the clipboard takes them; the clipboard owns it once set.
fn global(bytes: &[u8]) -> Option<HGLOBAL> {
    // SAFETY: a fresh block of the bytes' size, written while locked.
    unsafe {
        let h = GlobalAlloc(GHND, bytes.len().max(1));
        if h.is_null() {
            return None;
        }
        let p = GlobalLock(h) as *mut u8;
        if p.is_null() {
            GlobalFree(h);
            return None;
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
        GlobalUnlock(h);
        Some(h)
    }
}

/// Sets one format; a block the clipboard refused is freed.
fn set(fmt: u32, bytes: &[u8]) -> bool {
    let Some(h) = global(bytes) else { return false };
    // SAFETY: the clipboard is open and emptied by us; on success it owns `h`.
    unsafe {
        if SetClipboardData(fmt, h as HANDLE).is_null() {
            GlobalFree(h);
            return false;
        }
    }
    true
}

/// A DROPFILES block naming the files, as Explorer's Copy writes it.
fn drop_files(paths: &[&Path]) -> Vec<u8> {
    let header = std::mem::size_of::<DROPFILES>();
    let mut names: Vec<u16> = vec![];
    for p in paths {
        names.extend(p.as_os_str().encode_wide());
        names.push(0);
    }
    names.push(0);
    let mut out = vec![0u8; header];
    let d = DROPFILES { pFiles: header as u32, pt: POINT { x: 0, y: 0 }, fNC: 0, fWide: 1 };
    // SAFETY: `out` is exactly a DROPFILES long; DROPFILES is plain data.
    unsafe { std::ptr::write_unaligned(out.as_mut_ptr() as *mut DROPFILES, d) };
    out.extend(names.iter().flat_map(|c| c.to_le_bytes()));
    out
}

/// A picture as a bottom-up 32-bit DIB (BITMAPINFOHEADER and its pixels), as CF_DIB holds it.
fn dib_of(img: &image::RgbaImage) -> Vec<u8> {
    let (w, h) = img.dimensions();
    let mut out = Vec::with_capacity(40 + (w * h * 4) as usize);
    out.extend(40u32.to_le_bytes());
    out.extend((w as i32).to_le_bytes());
    out.extend((h as i32).to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(32u16.to_le_bytes());
    out.extend(0u32.to_le_bytes()); // BI_RGB
    out.extend((w * h * 4).to_le_bytes());
    out.extend(2835i32.to_le_bytes());
    out.extend(2835i32.to_le_bytes());
    out.extend(0u32.to_le_bytes());
    out.extend(0u32.to_le_bytes());
    for y in (0..h).rev() {
        for x in 0..w {
            let p = img.get_pixel(x, y).0;
            out.extend([p[2], p[1], p[0], p[3]]);
        }
    }
    out
}

const PICTURES: [&str; 10] = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "heic", "avif"];

fn is_picture(at: &Path) -> bool {
    at.extension().map(|e| e.to_string_lossy().to_lowercase()).is_some_and(|e| PICTURES.contains(&e.as_str()))
}

/// Puts the file on the clipboard: a picture as itself (PNG and a DIB) and as the file, anything
/// else as the file. True once it's there.
pub fn copy(at: &Path) -> bool {
    let picture = if is_picture(at) { image::open(at).ok().map(|i| i.to_rgba8()) } else { None };
    let Some(_open) = Open::new() else {
        log::warn!("Copy {}: the clipboard is busy", at.display());
        return false;
    };
    // SAFETY: the clipboard is open.
    unsafe { EmptyClipboard() };
    let mut ok = set(CF_HDROP as u32, &drop_files(&[at]));
    // Pasted as a copy, never a move of the cached file.
    set(format("Preferred DropEffect"), &1u32.to_le_bytes());
    if let Some(img) = picture {
        let mut png = std::io::Cursor::new(vec![]);
        if img.write_to(&mut png, image::ImageFormat::Png).is_ok() {
            ok |= set(format("PNG"), png.get_ref());
        }
        ok |= set(CF_DIB as u32, &dib_of(&img));
    }
    if !ok {
        log::warn!("Copy {}: the clipboard took nothing", at.display());
    }
    ok
}

/// Where the pointer is, on the screen.
pub fn pointer() -> Option<(f64, f64)> {
    let mut p = POINT { x: 0, y: 0 };
    // SAFETY: writes the point.
    (unsafe { GetCursorPos(&mut p) } != 0).then_some((p.x as f64, p.y as f64))
}

/// Windows' share window for the file, over the window in front. True once it's asked for: it
/// shows from the message loop, after the click that chose it.
pub fn share(at: &Path, _at_point: Option<(f64, f64)>) -> bool {
    // SAFETY: the window in front, ours when this is chosen from its menu.
    let hwnd = unsafe { GetForegroundWindow() } as isize;
    let at = at.to_path_buf();
    super::appkit::later(move || {
        if let Err(e) = share::show(hwnd as HWND, &at) {
            log::warn!("Share {}: {e}", at.display());
        }
    });
    true
}

mod share {
    use std::path::Path;

    use windows::ApplicationModel::DataTransfer::{DataRequestedEventArgs, DataTransferManager};
    use windows::Foundation::TypedEventHandler;
    use windows::Storage::{IStorageItem, StorageFile};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::IDataTransferManagerInterop;
    use windows::core::{HSTRING, Interface, factory};

    pub fn show(hwnd: super::HWND, at: &Path) -> windows::core::Result<()> {
        let hwnd = HWND(hwnd as _);
        let interop = factory::<DataTransferManager, IDataTransferManagerInterop>()?;
        // SAFETY: a live top-level window of this process.
        let manager: DataTransferManager = unsafe { interop.GetForWindow(hwnd)? };
        // The file, found before the window asks for it (on a thread of its own: a wait on the
        // window's thread would hold its messages).
        let path = HSTRING::from(at.as_os_str());
        let file = std::thread::spawn(move || StorageFile::GetFileFromPathAsync(&path)?.get().and_then(|f| windows::core::AgileReference::new(&f)))
            .join()
            .map_err(|_| windows::core::Error::from_hresult(windows::core::HRESULT(-2147467259)))??;
        let name = at.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let token = manager.DataRequested(&TypedEventHandler::<DataTransferManager, DataRequestedEventArgs>::new(move |_, args| {
            let Some(args) = args.as_ref() else { return Ok(()) };
            let given = (|| {
                let data = args.Request()?.Data()?;
                data.Properties()?.SetTitle(&HSTRING::from(name.as_str()))?;
                let items = windows_collections::IIterable::<IStorageItem>::from(vec![Some(file.resolve()?.cast::<IStorageItem>()?)]);
                data.SetStorageItemsReadOnly(&items)
            })();
            if let Err(e) = &given {
                log::warn!("Share {name}: {e}");
            }
            given
        }))?;
        // One share at a time: the handler goes once the window has asked (or on the next share).
        LAST.with(|l| {
            if let Some((m, t)) = l.replace(Some((manager.clone(), token))) {
                let _ = m.RemoveDataRequested(t);
            }
        });
        // SAFETY: the same window the manager is for.
        unsafe { interop.ShowShareUIForWindow(hwnd) }
    }

    thread_local! {
        static LAST: std::cell::RefCell<Option<(DataTransferManager, i64)>> = const { std::cell::RefCell::new(None) };
    }
}

/// Files on the clipboard (Explorer's Copy), as paths.
pub fn pasted_paths() -> Vec<PathBuf> {
    // SAFETY: the format is a constant.
    if unsafe { IsClipboardFormatAvailable(CF_HDROP as u32) } == 0 {
        return vec![];
    }
    let Some(_open) = Open::new() else { return vec![] };
    // SAFETY: the clipboard is open; an HDROP is read with DragQueryFileW and not freed (the
    // clipboard owns it).
    unsafe {
        let h = GetClipboardData(CF_HDROP as u32) as HDROP;
        if h.is_null() {
            return vec![];
        }
        let n = DragQueryFileW(h, u32::MAX, std::ptr::null_mut(), 0);
        (0..n)
            .filter_map(|i| {
                let len = DragQueryFileW(h, i, std::ptr::null_mut(), 0);
                let mut buf = vec![0u16; len as usize + 1];
                let got = DragQueryFileW(h, i, buf.as_mut_ptr(), buf.len() as u32);
                (got > 0).then(|| PathBuf::from(std::ffi::OsString::from_wide(&buf[..got as usize])))
            })
            .collect()
    }
}

/// A format's bytes, while the clipboard is open.
fn bytes_of(fmt: u32) -> Option<Vec<u8>> {
    // SAFETY: the clipboard is open (the caller holds `Open`); the block is read while locked.
    unsafe {
        let h = GetClipboardData(fmt);
        if h.is_null() {
            return None;
        }
        let size = GlobalSize(h as HGLOBAL);
        let p = GlobalLock(h as HGLOBAL) as *const u8;
        if p.is_null() {
            return None;
        }
        let out = std::slice::from_raw_parts(p, size).to_vec();
        GlobalUnlock(h as HGLOBAL);
        Some(out)
    }
}

/// A DIB (CF_DIB or CF_DIBV5) as a picture: its header, then its pixels; 24- and 32-bit, which is
/// what apps copy.
fn picture_of_dib(dib: &[u8]) -> Option<image::RgbaImage> {
    let int = |at: usize| dib.get(at..at + 4).map(|b| i32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    let header = int(0)? as usize;
    let w = int(4)?;
    let h = int(8)?;
    let bits = u16::from_le_bytes([*dib.get(14)?, *dib.get(15)?]);
    let compression = int(16)?;
    if w <= 0 || h == 0 || !(bits == 24 || bits == 32) {
        return None;
    }
    // BI_BITFIELDS keeps three masks after a 40-byte header.
    let masks = if compression == 3 && header == 40 { 12 } else { 0 };
    let start = header + masks;
    let (w, flip, h) = (w as u32, h > 0, h.unsigned_abs());
    let bpp = (bits / 8) as usize;
    let stride = (w as usize * bpp).div_ceil(4) * 4;
    let mut img = image::RgbaImage::new(w, h);
    // Many apps leave a 32-bit DIB's alpha all zero: opaque then.
    let mut any_alpha = false;
    for y in 0..h {
        let row = start + y as usize * stride;
        let to_y = if flip { h - 1 - y } else { y };
        for x in 0..w {
            let at = row + x as usize * bpp;
            let px = dib.get(at..at + bpp)?;
            let a = if bpp == 4 { px[3] } else { 255 };
            any_alpha |= bpp == 4 && a != 0;
            img.put_pixel(x, to_y, image::Rgba([px[2], px[1], px[0], a]));
        }
    }
    if bpp == 4 && !any_alpha {
        img.pixels_mut().for_each(|p| p.0[3] = 255);
    }
    Some(img)
}

/// A picture on the clipboard that isn't a file (a screenshot, a copied image), as PNG bytes: the
/// clipboard's own PNG when it has one, else its DIB made PNG.
pub fn pasted_picture() -> Option<Vec<u8>> {
    // SAFETY: the formats are constants or registered ones.
    let png = format("PNG");
    let has = |f: u32| unsafe { IsClipboardFormatAvailable(f) } != 0;
    if !has(png) && !has(CF_DIBV5 as u32) && !has(CF_DIB as u32) {
        return None;
    }
    let _open = Open::new()?;
    if has(png)
        && let Some(b) = bytes_of(png)
    {
        return Some(b);
    }
    let img = [CF_DIBV5 as u32, CF_DIB as u32].into_iter().filter(|f| has(*f)).find_map(|f| bytes_of(f).and_then(|b| picture_of_dib(&b)))?;
    let mut out = std::io::Cursor::new(vec![]);
    image::DynamicImage::ImageRgba8(img).write_to(&mut out, image::ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

/// Whether the clipboard holds words of its own, not just files.
pub fn has_words() -> bool {
    // SAFETY: the format is a constant.
    unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT as u32) != 0 }
}

