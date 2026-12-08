//! A page's `prompt` as Windows' own dialog (WebView2's own is off): its words, a field holding the
//! default, OK and Cancel. A dialog made from a template in memory, so no resource file is needed.

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::HSTRING;

const FIELD: i32 = 100;

struct State {
    default: String,
    said: Option<String>,
}

fn wide(out: &mut Vec<u16>, s: &str) {
    out.extend(s.encode_utf16());
    out.push(0);
}

fn dword(out: &mut Vec<u16>, v: u32) {
    out.push(v as u16);
    out.push((v >> 16) as u16);
}

/// The dialog's template: a static for the words, an edit, OK and Cancel, in dialog units.
fn template(title: &str, message: &str) -> Vec<u32> {
    let mut t: Vec<u16> = vec![];
    dword(&mut t, (DS_SETFONT | DS_MODALFRAME | DS_CENTER) as u32 | (WS_POPUP | WS_CAPTION | WS_SYSMENU).0);
    dword(&mut t, 0);
    t.push(4);
    t.extend([0u16, 0, 240, 86]);
    t.push(0); // no menu
    t.push(0); // the dialog class
    wide(&mut t, title);
    t.push(9);
    wide(&mut t, "Segoe UI");
    let items: [(u32, [i16; 4], u16, u16, &str); 4] = [
        (WS_CHILD.0 | WS_VISIBLE.0, [7, 7, 226, 28], 0xFFFF, 0x0082, message),
        (WS_CHILD.0 | WS_VISIBLE.0 | WS_BORDER.0 | WS_TABSTOP.0 | 0x0080 /* ES_AUTOHSCROLL */, [7, 40, 226, 14], FIELD as u16, 0x0081, ""),
        (WS_CHILD.0 | WS_VISIBLE.0 | WS_TABSTOP.0 | 0x0001 /* BS_DEFPUSHBUTTON */, [129, 64, 50, 14], IDOK.0 as u16, 0x0080, "OK"),
        (WS_CHILD.0 | WS_VISIBLE.0 | WS_TABSTOP.0, [183, 64, 50, 14], IDCANCEL.0 as u16, 0x0080, "Cancel"),
    ];
    for (style, [x, y, cx, cy], id, class, text) in items {
        if t.len() % 2 == 1 {
            t.push(0);
        }
        dword(&mut t, style);
        dword(&mut t, 0);
        t.extend([x as u16, y as u16, cx as u16, cy as u16]);
        t.push(id);
        t.push(0xFFFF);
        t.push(class);
        wide(&mut t, text);
        t.push(0);
    }
    if t.len() % 2 == 1 {
        t.push(0);
    }
    t.chunks(2).map(|c| c[0] as u32 | ((c[1] as u32) << 16)).collect()
}

unsafe extern "system" fn proc(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> isize {
    unsafe {
        match msg {
            WM_INITDIALOG => {
                SetWindowLongPtrW(h, GWLP_USERDATA, lp.0);
                let st = &*(lp.0 as *const State);
                let _ = SetDlgItemTextW(h, FIELD, &HSTRING::from(st.default.as_str()));
                if let Ok(field) = GetDlgItem(Some(h), FIELD) {
                    // EM_SETSEL: all of it chosen, to type over.
                    SendMessageW(field, 0x00B1, Some(WPARAM(0)), Some(LPARAM(-1)));
                    let _ = SetFocus(Some(field));
                }
                let _ = SetForegroundWindow(h);
                0
            }
            WM_COMMAND => {
                let id = (wp.0 & 0xFFFF) as i32;
                if id == IDOK.0 || id == IDCANCEL.0 {
                    if id == IDOK.0 {
                        let st = &mut *(GetWindowLongPtrW(h, GWLP_USERDATA) as *mut State);
                        let mut buf = vec![0u16; 32768];
                        let n = GetDlgItemTextW(h, FIELD, &mut buf) as usize;
                        st.said = Some(String::from_utf16_lossy(&buf[..n.min(buf.len())]));
                    }
                    let _ = EndDialog(h, id as isize);
                    return 1;
                }
                0
            }
            _ => 0,
        }
    }
}

/// Asks `message` with `default` in the field, owned by `owner`: what was typed if OK was pressed.
pub fn ask(owner: HWND, title: &str, message: &str, default: &str) -> Option<String> {
    let t = template(title, message);
    let mut st = State { default: default.to_string(), said: None };
    unsafe {
        let inst = GetModuleHandleW(None).ok().map(|h| h.into());
        DialogBoxIndirectParamW(inst, t.as_ptr() as *const DLGTEMPLATE, Some(owner), Some(proc), LPARAM(&mut st as *mut State as isize));
    }
    st.said
}
