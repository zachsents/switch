//! Typed bullets as lists, in chat's and a card's words: lines that start with a `•` read as items,
//! as a Markdown list's do. (Their line breaks are `Doc::of`'s, markdown.rs.) The same as every
//! surface's, held to `scripts/line-cases.json`: pages' is packages/gateway/src/pages/lines.ts, the
//! iPhone's Blocks.swift.

use std::borrow::Cow;
use std::ops::Range;

/// Before a typed item's words, in Markdown: a space no one types, so what they start with (`1.`,
/// `#`) stays words, and the item's words know to copy with their bullet (`markdown.rs`).
pub const LEAD: char = '\u{205F}';

fn bullet(c: char) -> bool {
    matches!(c, '•' | '◦' | '‣' | '⁃' | '∙' | '▪' | '▫' | '·')
}

/// The words after a typed bullet; none when it isn't an item's (another bullet, or a rule).
fn typed(line: &str) -> Option<&str> {
    let line = line.trim_start_matches([' ', '\t']);
    let after = line.strip_prefix(bullet)?;
    let words = after.trim_start();
    let item = words.len() < after.len() && !words.is_empty() && !words.starts_with(bullet) && !words.chars().all(|c| matches!(c, '-' | '*' | '_' | ' ' | '\t'));
    item.then_some(words)
}

/// How long a Markdown item's own marker is with the space after it, its indent aside.
fn marker(line: &str) -> Option<usize> {
    let line = line.trim_start_matches([' ', '\t']);
    let digits = line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let rest = match digits {
        0 => line.strip_prefix(['-', '*', '+']),
        1..=9 => line[digits..].strip_prefix(['.', ')']),
        _ => None,
    }?;
    let words = rest.trim_start_matches([' ', '\t']);
    (words.len() < rest.len() && !words.trim().is_empty()).then_some(line.len() - words.len())
}

/// A line's quote marks, with the space after each, and how many.
fn quote(line: &str) -> (&str, usize) {
    let (mut at, mut depth) = (0, 0);
    loop {
        let rest = &line[at..];
        let spaces = rest.len() - rest.trim_start_matches(' ').len();
        if spaces > 3 || !rest[spaces..].starts_with('>') {
            return (&line[..at], depth);
        }
        at += spaces + 1;
        depth += 1;
        if line[at..].starts_with([' ', '\t']) {
            at += 1;
        }
    }
}

/// A fence's mark, when the line opens one.
fn fence(line: &str) -> Option<&str> {
    let line = line.trim_start_matches(' ');
    let c = line.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let run = line.len() - line.trim_start_matches(c).len();
    (run >= 3 && !(c == '`' && line[run..].contains('`'))).then_some(&line[..run])
}

fn closes(line: &str, mark: &str) -> bool {
    let line = line.trim();
    line.starts_with(mark) && line.chars().all(|c| mark.starts_with(c))
}

/// Whether the line starts a block of raw HTML, which runs to the next blank line.
fn html(line: &str) -> bool {
    let Some(rest) = line.trim_start_matches(' ').strip_prefix('<') else { return false };
    let rest = rest.strip_prefix('/').unwrap_or(rest);
    let end = rest.find(|c: char| !c.is_ascii_alphanumeric()).unwrap_or(rest.len());
    (rest[end..].is_empty() || rest[end..].starts_with([' ', '\t', '>', '/'])) && crate::markdown::is_block(&rest[..end].to_ascii_lowercase())
}

fn width(line: &str) -> usize {
    line.chars().take_while(|c| matches!(c, ' ' | '\t')).map(|c| if c == '\t' { 4 } else { 1 }).sum()
}

struct Item {
    /// Where its bullet was written, and where its words go.
    at: usize,
    words: usize,
    typed: bool,
}

/// Markdown with its typed bullets made its own (`- `), nested as they were indented; what follows
/// one and isn't indented under it starts after the list, as it reads. Code and raw HTML are left as
/// they are, and so are words with no typed bullet in them.
pub fn typed_lists(text: &str) -> Cow<'_, str> {
    if !text.contains(bullet) || !text.lines().any(|l| typed(&l[quote(l).0.len()..]).is_some()) {
        return Cow::Borrowed(text);
    }
    let mut out: Vec<String> = vec![];
    let mut items: Vec<Item> = vec![];
    let mut depth = 0;
    let (mut blank, mut coded, mut raw) = (true, false, false);
    let mut fenced: Option<(String, usize)> = None;
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let (marks, now) = quote(line);
        let rest = &line[marks.len()..];
        if let Some((mark, at)) = &fenced {
            let inside = now >= *at;
            if !inside || closes(rest, mark) {
                fenced = None;
            }
            if inside {
                out.push(line.into());
                continue;
            }
        }
        if rest.trim().is_empty() {
            (blank, raw) = (true, false);
            out.push(line.into());
            continue;
        }
        if now != depth {
            // A quote's last bullet doesn't take in the line after the quote.
            if now < depth && !blank && items.iter().any(|i| i.typed) {
                out.push(marks.trim_end().into());
            }
            items.clear();
            (blank, coded, raw) = (true, false, false);
            depth = now;
        }
        let indent = width(rest);
        coded = indent >= 4 && items.is_empty() && (coded || blank);
        raw = raw || html(rest);
        let mark = fence(rest).filter(|_| indent < 4 && !raw);
        if coded || raw || mark.is_some() {
            if let Some(mark) = mark {
                fenced = Some((mark.into(), now));
                items.retain(|i| i.words <= indent);
            }
            out.push(line.into());
            blank = false;
            continue;
        }
        let trimmed = rest.trim_start_matches([' ', '\t']);
        let under = |items: &[Item]| items.last().map_or(0, |i| i.words);
        let put = |at: usize, words: &str| format!("{marks}{}{words}", " ".repeat(at));
        if let Some(words) = typed(rest) {
            items.retain(|i| i.at + 2 <= indent);
            let at = under(&items);
            // A task's box is read as one.
            let lead = if ["[ ] ", "[x] ", "[X] "].iter().any(|b| words.starts_with(b)) { String::new() } else { LEAD.to_string() };
            out.push(put(at, &format!("- {lead}{words}")));
            items.push(Item { at: indent, words: at + 2, typed: true });
        } else if let Some(len) = marker(rest) {
            items.retain(|i| i.at + 2 <= indent);
            if items.iter().any(|i| i.typed) {
                let at = under(&items);
                out.push(put(at, trimmed));
                items.push(Item { at: indent, words: at + len, typed: false });
            } else {
                out.push(line.into());
                items.push(Item { at: indent, words: indent + len, typed: false });
            }
        } else if let Some(first) = items.iter().find(|i| i.typed).map(|i| i.at) {
            // Under a bullet, its own words' next line; else the list is over.
            if indent <= first {
                items.retain(|i| i.words <= indent && i.at < first);
                if !blank {
                    out.push(marks.trim_end().into());
                }
            }
            out.push(put(under(&items), trimmed));
        } else {
            if blank {
                items.retain(|i| i.words <= indent);
            }
            out.push(line.into());
        }
        blank = false;
    }
    Cow::Owned(out.join("\n"))
}

/// Where an agent's words have marks at a line's start that don't show as words: a quote's, a list
/// item's. Their bytes, in order.
pub fn marks(text: &str) -> Vec<Range<usize>> {
    let mut out = vec![];
    let mut fenced: Option<String> = None;
    let mut at = 0;
    for line in text.split('\n') {
        let quoted = quote(line).0.len();
        let rest = &line[quoted..];
        let item = match &fenced {
            Some(mark) => {
                if closes(rest, mark) {
                    fenced = None;
                }
                0
            }
            None => {
                fenced = fence(rest).map(str::to_string);
                let indent = rest.len() - rest.trim_start_matches([' ', '\t']).len();
                match typed(rest) {
                    Some(words) => rest.len() - words.len(),
                    None => marker(rest).map_or(0, |n| indent + n),
                }
            }
        };
        if quoted + item > 0 {
            out.push(at..at + quoted + item);
        }
        at += line.len() + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use crate::markdown::Doc;

    #[derive(serde::Deserialize)]
    struct Case {
        #[serde(rename = "in")]
        input: String,
        out: Vec<String>,
    }

    /// Dec 21: a message quoting a draft, a title over four lines of typed bullets, ran together as
    /// one paragraph.
    #[test]
    fn lines_show_as_they_were_written() {
        let cases: Vec<Case> = serde_json::from_str(include_str!("../../../scripts/line-cases.json")).expect("cases");
        let wrong: Vec<String> = cases
            .iter()
            .filter_map(|c| {
                let got = Doc::of(&c.input).outline();
                (got != c.out).then(|| format!("{:?}\n  got  {got:?}\n  want {:?}", c.input, c.out))
            })
            .collect();
        assert!(wrong.is_empty(), "{} of {}:\n{}", wrong.len(), cases.len(), wrong.join("\n"));
    }

    #[test]
    fn a_document_keeps_markdowns_reading() {
        assert_eq!(Doc::reading("one\ntwo\n\n• three\n• four").outline(), ["one two", "• three • four"]);
    }

    #[test]
    fn markdown_has_no_breaks_of_its_own() {
        for (text, want) in [
            ("# Head\n\nwords\n\n---\n\n1. one\n2. two", vec!["Head", "words", "---", "1. one", "2. two"]),
            ("one<br>\ntwo", vec!["one", "two"]),
            ("- [x] one\n- [ ] two", vec!["• [x] one", "• [ ] two"]),
            ("• [x] one\n• 1. two", vec!["• [x] one", "• 1. two"]),
            ("**one\ntwo** three", vec!["one", "two three"]),
            ("<details>\n<summary>More</summary>\n\none\ntwo\n\n</details>", vec!["More", "one", "two"]),
            ("<pre>\n• one\n</pre>", vec!["` • one"]),
        ] {
            assert_eq!(Doc::of(text).outline(), want, "{text:?}");
        }
        assert_eq!(super::typed_lists("- one\n- two\nthree • four"), "- one\n- two\nthree • four");
    }

    /// A reply as it streams: every length of it reads, and none runs its lines together.
    #[test]
    fn a_half_written_list_keeps_its_lines() {
        let whole = "> today:\n> • added **one** thing\n> • `two`\nafter";
        for end in whole.char_indices().map(|(i, _)| i).skip(1) {
            let got = Doc::of(&whole[..end]).outline();
            assert!(got.iter().all(|l| l.matches('•').count() <= 1), "{:?}: {got:?}", &whole[..end]);
        }
        assert_eq!(Doc::of("• one\n• **two").outline(), ["• one", "• two"]);
    }

    #[test]
    fn marks_are_what_a_line_starts_with() {
        let text = "> a:\n> • b\n- c\n```\n- d\n```\n1. e";
        let shown: Vec<&str> = super::marks(text).into_iter().map(|r| &text[r]).collect();
        assert_eq!(shown, ["> ", "> • ", "- ", "1. "]);
    }
}
