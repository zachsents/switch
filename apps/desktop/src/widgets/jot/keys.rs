//! The keyboard in a widget written in Jot: a key as the web names it ("ArrowDown", "mod+k") against
//! one gpui heard, and which views of the tree it goes to. The holder asks these as a key comes, before
//! anything else in the window has it.

use gpui::Keystroke;
use switch_view::view::{Focus, Part, View};

/// gpui's name for one of the web's.
fn named(web: &str) -> String {
    match web {
        " " | "Space" | "Spacebar" => "space".into(),
        "Esc" => "escape".into(),
        k => k.strip_prefix("Arrow").unwrap_or(k).to_lowercase(),
    }
}

/// Whether what was pressed is the key a view names, its modifiers and all. `mod` is ⌘ on a Mac.
pub fn hits(name: &str, k: &Keystroke, mac: bool) -> bool {
    // The last part is the key; "+" itself is one ("mod++").
    let (before, key) = match name.strip_suffix('+') {
        Some(rest) => (rest.strip_suffix('+').unwrap_or(rest), "+"),
        None => name.rsplit_once('+').unwrap_or(("", name)),
    };
    let (mut control, mut alt, mut shift, mut platform) = (false, false, false, false);
    for m in before.split('+').filter(|m| !m.is_empty()) {
        match m.to_lowercase().as_str() {
            "mod" if mac => platform = true,
            "mod" | "ctrl" | "control" => control = true,
            "meta" | "cmd" | "command" => platform = true,
            "alt" | "option" => alt = true,
            "shift" => shift = true,
            _ => return false,
        }
    }
    let m = &k.modifiers;
    if key.chars().count() == 1 && key != " " && before.is_empty() {
        // A character by what it types ("?" is Shift and "/"), whichever keys that takes.
        return !m.control && !m.platform && (k.key_char.as_deref() == Some(key) || (!m.shift && !m.alt && k.key == key));
    }
    m.control == control && m.alt == alt && m.shift == shift && m.platform == platform && k.key.to_lowercase() == named(key)
}

/// What a key types, when it types a letter: a list's typeahead.
pub fn letter(k: &Keystroke) -> Option<String> {
    let m = &k.modifiers;
    if m.control || m.platform {
        return None;
    }
    let c = k.key_char.clone().filter(|c| c.chars().count() == 1 && !c.chars().any(|c| c.is_control() || c.is_whitespace()));
    c.or_else(|| (k.key.chars().count() == 1).then(|| k.key.clone()))
}

/// The views from the root down to `id`, it last; none when the tree has no such view.
pub fn path<'a>(root: &'a View, id: &str) -> Vec<&'a View> {
    fn go<'a>(v: &'a View, id: &str, out: &mut Vec<&'a View>) -> bool {
        out.push(v);
        if v.id == id || shown(v).iter().any(|k| go(k, id, out)) {
            return true;
        }
        out.pop();
        false
    }
    let mut out = vec![];
    go(root, id, &mut out);
    out
}

pub fn find<'a>(root: &'a View, id: &str) -> Option<&'a View> {
    path(root, id).pop()
}

/// The kids of a view that are drawn: a closed popup's or modal's content isn't.
pub fn shown(v: &View) -> &[View] {
    match &v.part {
        Part::Popup { open: false, .. } => &v.kids[..v.kids.len().min(1)],
        Part::Modal { open: false, .. } | Part::Toast { open: false, .. } => &[],
        _ => &v.kids,
    }
}

/// Every view drawn, in the order they're drawn.
pub fn each<'a>(v: &'a View, f: &mut impl FnMut(&'a View)) {
    f(v);
    shown(v).iter().for_each(|k| each(k, f));
}

/// The view that hears Escape or a press outside: the last one drawn that's open or asks for it. An
/// alert is one too, so what's under it doesn't close, but it hears neither.
pub fn top(root: &View) -> Option<&View> {
    let mut last = None;
    each(root, &mut |v| {
        let opens = matches!(v.part, Part::Popup { open: true, .. } | Part::Modal { open: true, .. } | Part::Toast { open: true, .. });
        if opens || v.on.dismiss {
            last = Some(v);
        }
    });
    last
}

/// Where Tab stops in a view, in order.
pub fn stops(v: &View) -> Vec<&str> {
    let mut out = vec![];
    each(v, &mut |k| {
        let control = matches!(k.part, Part::Field(_) | Part::Key { .. } | Part::Switch { .. } | Part::Check { .. } | Part::Entry { .. });
        let stop = match k.on.focus {
            Some(Focus::Tab) => true,
            Some(Focus::Quiet) => false,
            None => control || k.on.press,
        };
        if stop && !k.said.off && !k.said.hidden {
            out.push(k.id.as_str());
        }
    });
    out
}

/// The words in a view, as a screen reader names what holds them.
pub fn words(v: &View) -> String {
    if !v.said.label.is_empty() {
        return v.said.label.clone();
    }
    let own = match &v.part {
        Part::Text(t) => t.runs.iter().map(|r| r.t.as_str()).collect(),
        Part::Pair { label, value, .. } => format!("{label} {value}"),
        Part::Row(r) => r.label.clone(),
        Part::Pick(p) => p.label.clone(),
        Part::Tick { label, .. } | Part::Meter { label, .. } => label.clone(),
        Part::Image { alt, .. } => alt.clone(),
        Part::Markdown { md } => md.clone(),
        _ => String::new(),
    };
    let mut all = vec![own];
    all.extend(shown(v).iter().filter(|k| !k.said.hidden).map(words));
    all.retain(|w| !w.trim().is_empty());
    all.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::Modifiers;
    use switch_view::view::ModalKind;

    fn key(key: &str, char: Option<&str>, m: Modifiers) -> Keystroke {
        Keystroke { modifiers: m, key: key.into(), key_char: char.map(str::to_string), ..Default::default() }
    }

    #[test]
    fn keys_are_named_as_the_web_names_them() {
        let bare = Modifiers::default();
        let cmd = Modifiers { platform: true, ..bare };
        let ctrl = Modifiers { control: true, ..bare };
        let shift = Modifiers { shift: true, ..bare };
        assert!(hits("ArrowDown", &key("down", None, bare), true));
        assert!(!hits("ArrowDown", &key("down", None, shift), true));
        assert!(hits("shift+Tab", &key("tab", None, shift), true));
        assert!(hits(" ", &key("space", Some(" "), bare), true));
        assert!(hits("mod+k", &key("k", None, cmd), true));
        assert!(!hits("mod+k", &key("k", None, ctrl), true));
        assert!(hits("mod+k", &key("k", None, ctrl), false));
        assert!(hits("?", &key("/", Some("?"), shift), true));
        assert!(!hits("k", &key("k", Some("k"), cmd), true));
        assert!(hits("mod++", &key("+", None, cmd), true));
        assert!(hits("+", &key("=", Some("+"), shift), true));
    }

    #[test]
    fn a_letter_is_what_a_key_types_alone() {
        let bare = Modifiers::default();
        assert_eq!(letter(&key("a", Some("a"), bare)), Some("a".into()));
        assert_eq!(letter(&key("space", Some(" "), bare)), None);
        assert_eq!(letter(&key("enter", None, bare)), None);
        assert_eq!(letter(&key("a", None, Modifiers { platform: true, ..bare })), None);
    }

    fn modal(id: &str, open: bool, kid: View) -> View {
        let mut m = View::new(id, Part::Modal { open, kind: ModalKind::Dialog, title: String::new(), detail: String::new(), snap: vec![], free: false });
        m.kids = vec![kid];
        m
    }

    #[test]
    fn the_last_thing_open_hears_escape_and_whats_closed_hears_nothing() {
        let field = |id: &str| View::words(id, "x", 13., 16.).on(|o| o.focus = Some(Focus::Tab));
        let root = View::down("root", 0., vec![field("a"), modal("shut", false, field("b")), modal("open", true, field("c")), field("d")]);
        assert_eq!(top(&root).map(|v| v.id.as_str()), Some("open"));
        assert_eq!(stops(&root), ["a", "c", "d"]);
        assert!(find(&root, "b").is_none());
        assert_eq!(path(&root, "c").iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["root", "open", "c"]);
    }
}
