//! Bare addresses in words, made links, as the iPhone finds them (its `AutoLink.swift`, the
//! system's data detector): `http://` and `https://` addresses, `www.` ones (as `http://`), emails,
//! a bare name on a known top-level domain (`example.com/path`, as `https://`), and a US phone
//! number written as one (`(424) 372-4408`, `+1 424 372 4408`, as `tel:+1…`). A trailing period,
//! comma or unmatched parenthesis stays words (linkify). `scripts/autolink-cases.json` holds every
//! surface to the same answers.

use std::ops::Range;

/// Top-level domains that are files' extensions too (`main.rs`, `notes.md`, `Mail.app`): a bare
/// name on one is a link only with a path after it (`docs.rs/linkify`).
const FILES: [&str; 7] = ["md", "rs", "py", "sh", "zip", "mov", "app"];

/// Each address in the words: where it is, and where it goes, in order.
pub fn links_in(text: &str) -> Vec<(Range<usize>, String)> {
    let mut finder = linkify::LinkFinder::new();
    finder.url_must_have_scheme(false);
    let mut found: Vec<(Range<usize>, String)> = finder
        .links(text)
        .filter_map(|l| {
            let url = match l.kind() {
                linkify::LinkKind::Email => format!("mailto:{}", l.as_str()),
                _ => web(l.as_str())?,
            };
            Some((l.start()..l.end(), url))
        })
        .collect();
    let phones: Vec<_> = phones_in(text).into_iter().filter(|(r, _)| !found.iter().any(|(f, _)| f.start < r.end && r.start < f.end)).collect();
    found.extend(phones);
    found.sort_by_key(|(r, _)| r.start);
    found
}

/// A US number as people write one: `+1` or `1` maybe, the area code (in parentheses or not), then
/// the exchange and the line, with spaces, dots or dashes between; or `+1` and ten digits. Area
/// codes and exchanges start 2 to 9, so a date, a version or an order number isn't one.
const PHONE: &str = r"(?:\+1[ .-]?|1[ .-])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[ .-])[2-9]\d{2}[ .-]\d{4}|\+1[2-9]\d{9}";

/// Each phone number in the words, as `tel:+1` and its ten digits: none touching a letter, a digit
/// or what makes it part of something else (`#`, `$`, `/`, `@`, a `-` or `.` going on to digits).
pub fn phones_in(text: &str) -> Vec<(Range<usize>, String)> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(PHONE).expect("phone pattern"));
    RE.find_iter(text)
        .filter(|m| {
            let before = text[..m.start()].chars().next_back();
            let mut after = text[m.end()..].chars();
            let next = after.next();
            let then = after.next();
            let joined_before = before.is_some_and(|c| c.is_alphanumeric() || "_-.+/#$@&=?".contains(c));
            let joined_after = next.is_some_and(|c| c.is_alphanumeric() || "_/@".contains(c)) || (next.is_some_and(|c| "-.".contains(c)) && then.is_some_and(|c| c.is_ascii_digit()));
            !joined_before && !joined_after
        })
        .map(|m| {
            let digits: String = m.as_str().chars().filter(char::is_ascii_digit).collect();
            let ten = &digits[digits.len() - 10..];
            (m.range(), format!("tel:+1{ten}"))
        })
        .collect()
}

/// A web address as written: where it goes, if it's one to link.
fn web(s: &str) -> Option<String> {
    let lower = s.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(s.to_string());
    }
    if lower.contains("://") {
        return None;
    }
    if lower.starts_with("www.") {
        return Some(format!("http://{s}"));
    }
    let end = lower.find(['/', '?', '#', ':']).unwrap_or(lower.len());
    let host = &lower[..end];
    let (_, tld) = host.rsplit_once('.')?;
    let known = psl::suffix(host.as_bytes()).is_some_and(|x| x.is_known());
    let pathed = end < lower.len();
    (known && (pathed || !FILES.contains(&tld))).then(|| format!("https://{s}"))
}

/// Words that are one web address alone, round its whitespace: that address.
fn one_link(text: &str) -> Option<&str> {
    let text = text.trim();
    match links_in(text).as_slice() {
        [(range, url)] if range.start == 0 && range.end == text.len() && !url.starts_with("mailto:") && !url.starts_with("tel:") => Some(text),
        _ => None,
    }
}

/// What a paste puts in, given what's on the pasteboard and the character after the caret: one
/// address alone goes in with a space after it, so typing goes on past it (none when one's there
/// already). `None`: the paste as it is.
pub fn pasted(text: &str, next: Option<char>) -> Option<String> {
    if next.is_some_and(char::is_whitespace) {
        return None;
    }
    one_link(text).map(|url| format!("{url} "))
}

#[cfg(test)]
mod tests {
    use super::{links_in, pasted};

    #[derive(serde::Deserialize)]
    struct Cases {
        links: Vec<LinkCase>,
        paste: Vec<PasteCase>,
    }

    #[derive(serde::Deserialize)]
    struct LinkCase {
        #[serde(rename = "in")]
        input: String,
        /// Only as Markdown (an agent's words), only as plain words (a user's), or both.
        #[serde(default)]
        only: Option<String>,
        out: Vec<(String, String)>,
    }

    #[derive(serde::Deserialize)]
    struct PasteCase {
        before: String,
        paste: String,
        after: String,
        out: String,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!("../../../scripts/autolink-cases.json")).expect("cases")
    }

    #[test]
    fn plain_words_link_as_on_every_surface() {
        for c in cases().links.into_iter().filter(|c| c.only.as_deref() != Some("markdown")) {
            let got: Vec<(String, String)> = links_in(&c.input).into_iter().map(|(r, url)| (c.input[r].to_string(), url)).collect();
            assert_eq!(got, c.out, "{:?}", c.input);
        }
    }

    #[test]
    fn markdown_links_as_on_every_surface() {
        for c in cases().links.into_iter().filter(|c| c.only.as_deref() != Some("plain")) {
            assert_eq!(crate::markdown::Doc::of(&c.input).links(), c.out, "{:?}", c.input);
        }
    }

    #[test]
    fn a_pasted_address_gets_a_space_after_it() {
        for c in cases().paste {
            let put = pasted(&c.paste, c.after.chars().next()).unwrap_or_else(|| c.paste.clone());
            assert_eq!(format!("{}{put}{}", c.before, c.after), c.out, "{:?}", c.paste);
        }
    }
}
