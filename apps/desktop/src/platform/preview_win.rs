//! What Windows lends the preview window (`preview.rs`, Windows' Quick Look): a PDF's pages drawn
//! by Windows.Data.Pdf, a file's icon from the shell, and the file types' own preview handlers
//! (Explorer's preview pane's: RTF, fonts, mail, Office's once it's in) hosted in the window.

use std::path::Path;

use windows::Data::Pdf::{PdfDocument, PdfPageRenderOptions};
use windows::Storage::StorageFile;
use windows::Storage::Streams::{DataReader, InMemoryRandomAccessStream};
use windows::Win32::Foundation::{HWND, RECT, SIZE};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAP, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, DeleteObject, GetDC, GetDIBits, GetObjectW, HBITMAP, HGDIOBJ, ReleaseDC,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CLSCTX_LOCAL_SERVER, CLSIDFromString, CoCreateInstance, STGM_READ};
use windows::Win32::UI::Shell::PropertiesSystem::{IInitializeWithFile, IInitializeWithStream};
use windows::Win32::UI::Shell::{
    ASSOCF_INIT_DEFAULTTOSTAR, ASSOCSTR_SHELLEXTENSION, AssocQueryStringW, IInitializeWithItem, IPreviewHandler, IPreviewHandlerVisuals, IShellItem,
    IShellItemImageFactory, SHCreateItemFromParsingName, SHCreateStreamOnFileEx, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
};
use windows::Win32::Foundation::{COLORREF, LPARAM, LRESULT, WPARAM};
use windows::Win32::Graphics::Gdi::{COLOR_WINDOW, HBRUSH};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, LWA_ALPHA, RegisterClassW, SWP_NOACTIVATE, SWP_NOZORDER,
    SetLayeredWindowAttributes, SetWindowPos, WNDCLASSW, WS_CHILD, WS_CLIPCHILDREN, WS_EX_LAYERED, WS_VISIBLE,
};
use windows::core::{GUID, HSTRING, Interface, PCWSTR, PWSTR, Result, w};

/// A PDF's pages, each drawn `width` pixels wide as a PNG, handed to `each` as they're done (its
/// number, how many there are, the picture). Stops when `each` says so.
pub fn pdf_pages(path: &Path, width: u32, mut each: impl FnMut(usize, usize, Vec<u8>) -> bool) -> Result<()> {
    let file = StorageFile::GetFileFromPathAsync(&HSTRING::from(path.as_os_str()))?.get()?;
    let doc = PdfDocument::LoadFromFileAsync(&file)?.get()?;
    let count = doc.PageCount()? as usize;
    for i in 0..count {
        let page = doc.GetPage(i as u32)?;
        let options = PdfPageRenderOptions::new()?;
        options.SetDestinationWidth(width)?;
        let stream = InMemoryRandomAccessStream::new()?;
        page.RenderWithOptionsToStreamAsync(&stream, &options)?.get()?;
        let len = stream.Size()? as u32;
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        reader.LoadAsync(len)?.get()?;
        let mut png = vec![0u8; len as usize];
        reader.ReadBytes(&mut png)?;
        if !each(i, count, png) {
            break;
        }
    }
    Ok(())
}

/// The file's icon as the shell draws it, `side` pixels square at most, as BGRA rows (width,
/// height, bytes). On the thread COM was started on for the window (the main one).
pub fn icon(path: &Path, side: i32) -> Option<(u32, u32, Vec<u8>)> {
    // SAFETY: the shell's calls with what they ask for; the bitmap is ours and deleted.
    unsafe {
        let item: IShellItemImageFactory = SHCreateItemFromParsingName(&HSTRING::from(path.as_os_str()), None).ok()?;
        let bitmap = item.GetImage(SIZE { cx: side, cy: side }, SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK).ok()?;
        let got = pixels(bitmap);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        got
    }
}

unsafe fn pixels(bitmap: HBITMAP) -> Option<(u32, u32, Vec<u8>)> {
    unsafe {
        let mut b = BITMAP::default();
        if GetObjectW(HGDIOBJ(bitmap.0), size_of::<BITMAP>() as i32, Some(&mut b as *mut _ as *mut _)) == 0 {
            return None;
        }
        let (w, h) = (b.bmWidth, b.bmHeight.abs());
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                // Top row first.
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bytes = vec![0u8; (w * h * 4) as usize];
        let dc = GetDC(None);
        let lines = GetDIBits(dc, bitmap, 0, h as u32, Some(bytes.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS);
        ReleaseDC(None, dc);
        (lines == h).then_some((w as u32, h as u32, bytes))
    }
}

/// The preview handler registered for a file's type, if one is.
fn handler_of(path: &Path) -> Option<GUID> {
    let ext = format!(".{}", path.extension()?.to_string_lossy());
    let mut out = [0u16; 64];
    let mut len = out.len() as u32;
    // SAFETY: a lookup into a buffer of the length given.
    unsafe {
        AssocQueryStringW(
            ASSOCF_INIT_DEFAULTTOSTAR,
            ASSOCSTR_SHELLEXTENSION,
            &HSTRING::from(ext),
            w!("{8895b1c6-b41f-4c1c-a562-0d564250836f}"),
            Some(PWSTR(out.as_mut_ptr())),
            &mut len,
        )
        .ok()
        .ok()?;
        CLSIDFromString(PCWSTR(out.as_ptr())).ok()
    }
}

/// Windows' text previewer: text shows in the app's own look instead.
const TEXT_PREVIEWER: GUID = GUID::from_u128(0x1531d583_8375_4d3f_b5fb_d23bbd169f22);

/// Whether Windows has a preview handler for the file's type (other than its text previewer).
pub fn has_handler(path: &Path) -> bool {
    handler_of(path).is_some_and(|g| g != TEXT_PREVIEWER)
}

/// A file's preview handler, drawing it in a window of its own inside `parent`.
pub struct Hosted {
    handler: IPreviewHandler,
    /// The window it draws in: a child of gpui's, layered so it has a surface of its own (gpui's
    /// window has none for GDI to draw children into).
    host: HWND,
}

unsafe extern "system" fn host_proc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // SAFETY: the system's default for every message.
    unsafe { DefWindowProcW(h, m, w, l) }
}

/// The host window's class, registered once.
fn host_class() -> PCWSTR {
    static ONCE: std::sync::Once = std::sync::Once::new();
    let name = w!("SwitchPreviewHost");
    ONCE.call_once(|| {
        // SAFETY: a class of default behaviour, registered once for this process.
        unsafe {
            let class = WNDCLASSW {
                lpfnWndProc: Some(host_proc),
                hInstance: GetModuleHandleW(None).map(|m| windows::Win32::Foundation::HINSTANCE(m.0)).unwrap_or_default(),
                lpszClassName: name,
                hbrBackground: HBRUSH((COLOR_WINDOW.0 + 1) as isize as *mut _),
                ..Default::default()
            };
            RegisterClassW(&class);
        }
    });
    name
}

impl Hosted {
    /// Starts the file's handler in `parent` (a gpui window's HWND), within `rect` (its client
    /// area's pixels).
    /// Its ground and ink are the window's (`bg`, `ink`: 0xRRGGBB), as Explorer gives its pane's.
    pub fn open(path: &Path, parent: isize, rect: [i32; 4], bg: u32, ink: u32) -> Result<Hosted> {
        let clsid = handler_of(path).ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_NOINTERFACE))?;
        // SAFETY: COM on the window's thread, with what each call asks for.
        unsafe {
            // Most run in the system's surrogate (prevhost), as Explorer's pane has them.
            let handler: IPreviewHandler = CoCreateInstance(&clsid, None, CLSCTX_LOCAL_SERVER).or_else(|_| CoCreateInstance(&clsid, None, CLSCTX_INPROC_SERVER))?;
            let wide = HSTRING::from(path.as_os_str());
            if let Ok(i) = handler.cast::<IInitializeWithFile>() {
                i.Initialize(&wide, STGM_READ.0)?;
            } else if let Ok(i) = handler.cast::<IInitializeWithStream>() {
                let stream = SHCreateStreamOnFileEx(&wide, STGM_READ.0, 0, false, None)?;
                i.Initialize(&stream, STGM_READ.0)?;
            } else {
                let item: IShellItem = SHCreateItemFromParsingName(&wide, None)?;
                handler.cast::<IInitializeWithItem>()?.Initialize(&item, STGM_READ.0)?;
            }
            let host = CreateWindowExW(
                WS_EX_LAYERED,
                host_class(),
                w!(""),
                WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN,
                rect[0],
                rect[1],
                rect[2] - rect[0],
                rect[3] - rect[1],
                Some(HWND(parent as *mut _)),
                None,
                None,
                None,
            )?;
            let _ = SetLayeredWindowAttributes(host, COLORREF(0), 255, LWA_ALPHA);
            let r = RECT { left: 0, top: 0, right: rect[2] - rect[0], bottom: rect[3] - rect[1] };
            if let Ok(v) = handler.cast::<IPreviewHandlerVisuals>() {
                let bgr = |c: u32| COLORREF(((c & 0xff) << 16) | (c & 0xff00) | ((c >> 16) & 0xff));
                let _ = v.SetBackgroundColor(bgr(bg));
                let _ = v.SetTextColor(bgr(ink));
            }
            let shown = handler.SetWindow(host, &r).and_then(|_| handler.DoPreview());
            if let Err(e) = shown {
                let _ = handler.Unload();
                let _ = DestroyWindow(host);
                return Err(e);
            }
            Ok(Hosted { handler, host })
        }
    }

    /// Where it draws in the window, as the window's laid out again.
    pub fn place(&self, rect: [i32; 4]) {
        let (w, h) = (rect[2] - rect[0], rect[3] - rect[1]);
        let r = RECT { left: 0, top: 0, right: w, bottom: h };
        // SAFETY: our window and the handler's own call.
        unsafe {
            let _ = SetWindowPos(self.host, None, rect[0], rect[1], w, h, SWP_NOZORDER | SWP_NOACTIVATE);
            let _ = self.handler.SetRect(&r);
        }
    }
}

impl Drop for Hosted {
    fn drop(&mut self) {
        // SAFETY: the handler's own call, once.
        unsafe {
            let _ = self.handler.Unload();
            let _ = DestroyWindow(self.host);
        }
    }
}
