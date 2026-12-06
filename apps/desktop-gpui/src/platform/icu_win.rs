//! Days, times and figures in this PC's language, as Foundation's formatters give them on a Mac:
//! Windows' own ICU (icuin.dll, there since Windows 10) with CLDR's patterns for the user's locale,
//! the clock (12 or 24 hours) as the user set it in Windows. Each formatter is made once and kept.

use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;

use windows_sys::Win32::Globalization::{
    GetLocaleInfoEx, GetUserDefaultLocaleName, LOCALE_STIMEFORMAT, U_ZERO_ERROR, UDAT_PATTERN, UNUM_DECIMAL, UNUM_GROUPING_USED, UNUM_MAX_FRACTION_DIGITS,
    UNUM_MIN_FRACTION_DIGITS, UNUM_PERCENT, UNUM_ROUND_HALFUP, UNUM_ROUNDING_MODE, udat_format, udat_open, udatpg_getBestPattern, udatpg_open,
    unum_formatDouble, unum_open, unum_setAttribute,
};

type Formatter = *mut *mut c_void;

thread_local! {
    static DATES: RefCell<HashMap<&'static str, Formatter>> = RefCell::default();
    static NUMBERS: RefCell<HashMap<(bool, usize), Formatter>> = RefCell::default();
}

/// The user's locale as Windows names it ("en-US", "de-DE").
fn windows_locale() -> String {
    let mut buf = [0u16; 85];
    // SAFETY: a buffer of LOCALE_NAME_MAX_LENGTH.
    let n = unsafe { GetUserDefaultLocaleName(buf.as_mut_ptr(), buf.len() as i32) };
    if n <= 1 { "en-US".into() } else { String::from_utf16_lossy(&buf[..n as usize - 1]) }
}

/// The locale as ICU names it, nul-terminated ("en_US").
fn icu_locale() -> Vec<u8> {
    let mut id = windows_locale().replace('-', "_").into_bytes();
    id.push(0);
    id
}

/// Whether the user's clock is 24 hours: their time format has `H`, not `h`.
fn clock_24() -> bool {
    let mut buf = [0u16; 80];
    // SAFETY: the user's locale (null) and a buffer of its size.
    let n = unsafe { GetLocaleInfoEx(std::ptr::null(), LOCALE_STIMEFORMAT, buf.as_mut_ptr(), buf.len() as i32) };
    n > 0 && String::from_utf16_lossy(&buf[..n as usize]).contains('H')
}

fn read(f: impl Fn(*mut u16, i32, &mut i32) -> i32) -> Option<String> {
    let mut buf = vec![0u16; 128];
    let mut status = U_ZERO_ERROR;
    let n = f(buf.as_mut_ptr(), buf.len() as i32, &mut status);
    if status > U_ZERO_ERROR || n < 0 {
        return None;
    }
    buf.truncate((n as usize).min(buf.len()));
    Some(String::from_utf16_lossy(&buf))
}

/// A time as the user's locale writes a CLDR skeleton ("EEEEMMMd", "jmm"); `j` is their clock.
pub fn date(skeleton: &'static str, ms: f64) -> Option<String> {
    let made = DATES.with(|d| d.borrow().get(skeleton).copied());
    let fmt = match made {
        Some(f) => f,
        None => {
            let locale = icu_locale();
            let skeleton_of = skeleton.replace('j', if clock_24() { "H" } else { "h" });
            let wide: Vec<u16> = skeleton_of.encode_utf16().collect();
            let mut status = U_ZERO_ERROR;
            // SAFETY: a generator for a nul-terminated locale; it's kept open with its formatter.
            let generator = unsafe { udatpg_open(locale.as_ptr(), &mut status) };
            if status > U_ZERO_ERROR || generator.is_null() {
                return None;
            }
            // SAFETY: the generator, the skeleton and a buffer of its stated size.
            let pattern = read(|buf, cap, status| unsafe { udatpg_getBestPattern(generator, wide.as_ptr(), wide.len() as i32, buf, cap, status) })?;
            let pattern: Vec<u16> = pattern.encode_utf16().collect();
            let mut status = U_ZERO_ERROR;
            // SAFETY: a pattern formatter in the default zone (null, -1) for the locale.
            let f = unsafe { udat_open(UDAT_PATTERN, UDAT_PATTERN, locale.as_ptr(), std::ptr::null(), -1, pattern.as_ptr(), pattern.len() as i32, &mut status) };
            if status > U_ZERO_ERROR || f.is_null() {
                return None;
            }
            DATES.with(|d| d.borrow_mut().insert(skeleton, f));
            f
        }
    };
    // SAFETY: a live formatter (kept for the thread's life) and a buffer of its stated size.
    read(|buf, cap, status| unsafe { udat_format(fmt as *const *const c_void, ms, buf, cap, std::ptr::null_mut(), status) })
}

/// A figure grouped as the locale groups, to at most `places` places, rounded half away from
/// zero; or a share as a whole percent.
pub fn number(v: f64, places: usize, percent: bool) -> Option<String> {
    let key = (percent, places);
    let made = NUMBERS.with(|n| n.borrow().get(&key).copied());
    let fmt = match made {
        Some(f) => f,
        None => {
            let locale = icu_locale();
            let mut status = U_ZERO_ERROR;
            // SAFETY: a decimal or percent formatter for a nul-terminated locale, no pattern.
            let f = unsafe { unum_open(if percent { UNUM_PERCENT } else { UNUM_DECIMAL }, std::ptr::null(), 0, locale.as_ptr(), std::ptr::null_mut(), &mut status) };
            if status > U_ZERO_ERROR || f.is_null() {
                return None;
            }
            // SAFETY: the live formatter's attributes.
            unsafe {
                unum_setAttribute(f, UNUM_GROUPING_USED, 1);
                unum_setAttribute(f, UNUM_MIN_FRACTION_DIGITS, 0);
                unum_setAttribute(f, UNUM_MAX_FRACTION_DIGITS, places as i32);
                unum_setAttribute(f, UNUM_ROUNDING_MODE, UNUM_ROUND_HALFUP);
            }
            NUMBERS.with(|n| n.borrow_mut().insert(key, f));
            f
        }
    };
    // SAFETY: a live formatter and a buffer of its stated size.
    read(|buf, cap, status| unsafe { unum_formatDouble(fmt as *const *const c_void, v, buf, cap, std::ptr::null_mut(), status) })
}

/// The user's locale as a BCP 47 tag ("de-DE").
pub fn tag() -> String {
    windows_locale()
}
