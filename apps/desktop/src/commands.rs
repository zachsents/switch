//! What the window can be told to do, from a shortcut, the palette, the menu bar or a right-click
//! (the desktop's `shared/commands.ts`, `ui/use-commands.ts` and `ui/use-shortcuts.ts`): one list,
//! so each does the same thing however it's asked. `Do(command)` is the one action; the menu bar and
//! the key bindings carry it.

use gpui::{App, KeyBinding, Window};
use serde_json::json;

use crate::brain::HOME;
use crate::model::model;
use crate::nav::{Nav, Page};
use crate::shell::Shell;
use crate::spaces;

#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    /// ⌘K.
    Find,
    /// ⌘/: the composer, from anywhere (`platform/hotkey.rs`).
    Compose,
    /// ⌘F's bar on the space's chat.
    FindIn,
    /// To the message box, on the space's page.
    Message,
    /// ⌘L: the menu's Chat, the same as New Message.
    Chat,
    Home,
    /// The enclosing space; from a thread, back.
    Up,
    Next,
    Previous,
    Back,
    Forward,
    Connections,
    Shortcuts,
    Memory,
    System,
    Dictate,
    /// Stops the running turn: the thread open's, else the space's own.
    Stop,
    /// ⌘R: a number beside each of the last nine messages on screen (1 the newest); its digit
    /// replies to it whole, as R on a message picked.
    QuickReply,
    Space(String),
    /// ⌘2 to ⌘9: the space at that place among Home's (1 the first).
    Nth(usize),
    /// The keyboard to the rail's first row, or back to the box.
    Sidebar,
    /// The keyboard to the first control in the space's widgets, or back to the box.
    Widgets,
    /// ⌥⌘N: the palette, to name a new space.
    NewSpace,
    /// The system's file panel, its files to the box.
    Attach,
    /// The text a size bigger (1), smaller (-1), or as it comes (0).
    TextSize(i8),
    /// Light, or dark: the other of the one shown.
    Appearance,
    /// Done to a space: the one open (None), or the one right-clicked.
    Rename(Option<String>),
    Split(Option<String>),
    Archive(Option<String>),
    Unarchive(String),
    CopyLink(Option<String>),
    /// `to` None is the top level.
    Move(String, Option<String>),
    /// Settings, open at one of its sections.
    Settings(String),
    /// A `switchboard://` link opened.
    Link(String),
    /// A terminal in a window of its own.
    Terminal,
    /// A terminal pinned in a space: the one open (None), or the one right-clicked.
    PinTerminal(Option<String>),
}

/// The one action every command rides on.
#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = switch, no_json)]
pub struct Do(pub Command);

/// An action item opened in a window of its own (the asks' window answers it).
#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = switch, no_json)]
pub struct OpenItem(pub String);

/// Escape: up a space, unless something of its own takes it.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct Escape;

/// Lists' keys, for the row with the keyboard: the rail's, a piece of work's steps.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct NextRow;
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct PreviousRow;
/// An ask's Approve (or Done), on its row or in its window.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct Approve;
/// An ask's Dismiss, on its row or in its window; on a running row, its Stop.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct Dismiss;
/// An ask's command, opened in a terminal on this Mac, on its row or in its window.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct OpenCommand;
/// A question's option, by its place (1 the first), in its window.
#[derive(Clone, Debug, PartialEq, gpui::Action)]
#[action(namespace = switch, no_json)]
pub struct Choose(pub usize);
/// The chat's message picked from the keys: the one before or after it.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct PickUp;
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct PickDown;
/// Done to the message picked.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct ReplyPicked;
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct ReactPicked;
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct CopyPicked;
/// The message picked, out of the space open, when it shows in others too.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct RemovePicked;
/// The message picked, whole, in its reading window (as its More).
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct ReadPicked;
/// Settings' next and previous section.
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct NextSection;
#[derive(Clone, Debug, PartialEq, Default, gpui::Action)]
#[action(namespace = switch)]
pub struct PreviousSection;

/// What a shortcut does: a command (the palette runs it too), another action (its binding made
/// for a key and a context), or a key a part takes itself (listed only).
pub enum Act {
    Do(Command),
    Action(fn(&'static str, Option<&'static str>) -> KeyBinding),
    Own,
}

macro_rules! act {
    ($a:expr) => {
        Act::Action(|k, c| key_binding(k, $a, c))
    };
}

/// A shortcut: its group and name in the sheet, its keys (gpui's; the first two shown), where they
/// hold, and what they do.
pub struct Shortcut {
    pub group: &'static str,
    pub label: &'static str,
    pub keys: Vec<&'static str>,
    pub context: Option<&'static str>,
    pub act: Act,
    /// Shown in the sheet with these keys instead: a range, or a key a part takes.
    pub shown: Option<&'static str>,
}

/// The one list: the window's keys, the ⇧⌘/ sheet, Settings' list and the palette's commands.
pub fn shortcuts() -> Vec<Shortcut> {
    fn s(group: &'static str, label: &'static str, keys: &[&'static str], context: Option<&'static str>, act: Act) -> Shortcut {
        Shortcut { group, label, keys: keys.to_vec(), context, act, shown: None }
    }
    fn own(group: &'static str, label: &'static str, shown: &'static str) -> Shortcut {
        Shortcut { group, label, keys: vec![], context: None, act: Act::Own, shown: Some(shown) }
    }
    fn c(group: &'static str, label: &'static str, keys: &[&'static str], cmd: Command) -> Shortcut {
        s(group, label, keys, None, Act::Do(cmd))
    }
    let mut out = vec![
        c("General", "Find", &["cmd-k"], Command::Find),
        c("General", "Composer", &[crate::platform::hotkey::KEY], Command::Compose),
        c("General", "Keyboard Shortcuts", &["cmd-?"], Command::Shortcuts),
        c("General", "Settings", &["cmd-,"], Command::Settings("general".into())),
        c("General", "Dictate", &["cmd-d"], Command::Dictate),
        c("General", "Bigger Text", &["cmd-=", "cmd-+"], Command::TextSize(1)),
        c("General", "Smaller Text", &["cmd--"], Command::TextSize(-1)),
        c("General", "Actual Size", &["cmd-0"], Command::TextSize(0)),
        c("General", "Light or Dark", &["cmd-alt-t"], Command::Appearance),
        c("General", "New Terminal", &["cmd-t"], Command::Terminal),
        own("General", "Close Window", "⌘W"),
        c("Go", "Home", &["cmd-shift-h", "cmd-1"], Command::Home),
        own("Go", "Spaces in Order", "⌘2–⌘9"),
        c("Go", "Previous Space", &["cmd-up"], Command::Previous),
        c("Go", "Next Space", &["cmd-down"], Command::Next),
        own("Go", "Enclosing Space", "⎋"),
        c("Go", "Back", &["cmd-["], Command::Back),
        c("Go", "Forward", &["cmd-]"], Command::Forward),
        c("Go", "Sidebar", &["cmd-j"], Command::Sidebar),
        c("Go", "Widgets", &["cmd-shift-j"], Command::Widgets),
        c("Go", "New Message", &["cmd-n"], Command::Message),
        s("Go", "To the Message Box", &["/"], Some("Switch && !TextField && !Terminal"), act!(crate::app::ToBox)),
        c("Go", "Chat", &["cmd-l"], Command::Chat),
        c("Space", "New Space", &["cmd-alt-n"], Command::NewSpace),
        c("Space", "Split Off", &["cmd-shift-n"], Command::Split(None)),
        c("Space", "Rename", &["cmd-shift-r"], Command::Rename(None)),
        c("Space", "Copy Link", &["cmd-shift-c"], Command::CopyLink(None)),
        c("Space", "Archive", &["ctrl-cmd-a"], Command::Archive(None)),
        c("Space", "Find in Chat", &["cmd-f"], Command::FindIn),
        c("Space", "Attach Files", &["cmd-shift-a"], Command::Attach),
        c("Space", "Add Terminal", &["cmd-shift-t"], Command::PinTerminal(None)),
        c("Space", "Stop", &["cmd-."], Command::Stop),
        own("Messages", "Send", "↵"),
        own("Messages", "New Line", "⇧↵"),
        own("Messages", "Edit Last", "↑"),
        own("Messages", "Accept Suggestion", "⇥"),
        Shortcut { group: "Messages", label: "Quick Reply", keys: vec!["cmd-r"], context: None, act: Act::Do(Command::QuickReply), shown: Some("⌘R 1–9") },
        own("Messages", "Cancel Reply", "⎋"),
        own("Messages", "Cancel Edit", "⎋"),
        own("Messages", "Cancel Dictation", "⎋"),
        own("Messages", "Finish Dictation", "↵"),
        s("Messages", "Pick a Message", &["alt-up"], Some("Chat && !TextField"), act!(PickUp)),
        s("Messages", "Previous Message", &["up", "k", "alt-up"], Some("Picking && !TextField"), act!(PickUp)),
        s("Messages", "Next Message", &["down", "j", "alt-down"], Some("Picking && !TextField"), act!(PickDown)),
        s("Messages", "Reply", &["r", "enter"], Some("Picking && !TextField"), act!(ReplyPicked)),
        s("Messages", "React", &["t", "e"], Some("Picking && !TextField"), act!(ReactPicked)),
        s("Messages", "Copy", &["c", "cmd-c"], Some("Picking && !TextField"), act!(CopyPicked)),
        s("Messages", "Read Whole", &["space", "o"], Some("Picking && !TextField"), act!(ReadPicked)),
        s("Messages", "Remove from Space", &["backspace", "delete"], Some("Picking && !TextField"), act!(RemovePicked)),
        s("Messages", "Undo Remove", &["cmd-z"], Some("Switch && !TextField"), act!(ui_sdk::native::text_field::Undo)),
        s("Lists", "Previous Row", &["up", "k"], Some("Row"), act!(PreviousRow)),
        s("Lists", "Next Row", &["down", "j"], Some("Row"), act!(NextRow)),
        s("Lists", "Previous Row", &["k"], Some("Thread && !TextField"), act!(PreviousRow)),
        s("Lists", "Next Row", &["j"], Some("Thread && !TextField"), act!(NextRow)),
        own("Lists", "Open", "↵"),
        own("Lists", "Back to the Box", "⎋"),
        s("Asks", "Approve", &["cmd-enter"], Some("Rail"), act!(Approve)),
        s("Asks", "Dismiss", &["cmd-backspace"], Some("Rail"), act!(Dismiss)),
        s("Asks", "Approve", &["cmd-enter"], Some("AskWindow"), act!(Approve)),
        s("Asks", "Dismiss", &["cmd-backspace"], Some("AskWindow && !TextField"), act!(Dismiss)),
        s("Asks", "Approve", &["cmd-enter"], Some("AskCard"), act!(Approve)),
        s("Asks", "Dismiss", &["cmd-backspace"], Some("AskCard && !TextField"), act!(Dismiss)),
        s("Asks", "Open in Terminal", &["cmd-o"], Some("Rail"), act!(OpenCommand)),
        s("Asks", "Open in Terminal", &["cmd-o"], Some("AskWindow"), act!(OpenCommand)),
        s("Asks", "Open in Terminal", &["cmd-o"], Some("AskCard"), act!(OpenCommand)),
        own("Asks", "Choose an Option", "⌘1–⌘9"),
        s("Running", "Stop", &["cmd-backspace", "cmd-."], Some("Work"), act!(Dismiss)),
        s("Reader", "Contents", &["ctrl-cmd-s"], Some("Reader"), act!(crate::reader::Contents)),
        s("Settings", "Next Section", &["ctrl-tab", "cmd-}"], Some("Settings"), act!(NextSection)),
        s("Settings", "Previous Section", &["ctrl-shift-tab", "cmd-{"], Some("Settings"), act!(PreviousSection)),
    ];
    // Each of Settings' sections, by its name, in the palette.
    for (key, label) in crate::settings::SECTIONS.into_iter().filter(|(k, _)| *k != "general") {
        out.push(Shortcut { group: "Settings", label, keys: vec![], context: None, act: Act::Do(Command::Settings(key.into())), shown: None });
    }
    out
}

/// A binding whose ⌘ is the platform's command key: Ctrl where there's no ⌘ (Windows), where
/// gpui's `cmd` would be the Windows key.
/// Whether a key's modifiers hold the shortcut key: ⌘ on a Mac, Ctrl on Windows.
pub fn primary(m: &gpui::Modifiers) -> bool {
    if cfg!(target_os = "macos") { m.platform } else { m.control }
}

/// The shortcut key and nothing else held (no ⇧, ⌥ or the other of ⌘ and Ctrl).
pub fn primary_only(m: &gpui::Modifiers) -> bool {
    let other = if cfg!(target_os = "macos") { m.control } else { m.platform };
    primary(m) && !other && !m.shift && !m.alt
}

pub fn key_binding<A: gpui::Action>(keys: &'static str, action: A, context: Option<&str>) -> KeyBinding {
    KeyBinding::new(platform_keys(keys), action, context)
}

#[cfg(target_os = "macos")]
pub fn platform_keys(keys: &'static str) -> &'static str {
    keys
}

/// `cmd-` as `ctrl-`, each made once and kept for the app's life, as a binding's keys are.
#[cfg(not(target_os = "macos"))]
pub fn platform_keys(keys: &'static str) -> &'static str {
    static MADE: std::sync::Mutex<Vec<(&'static str, &'static str)>> = std::sync::Mutex::new(vec![]);
    if !keys.contains("cmd-") {
        return keys;
    }
    let mut made = MADE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some((_, k)) = made.iter().find(|(from, _)| *from == keys) {
        return k;
    }
    let k: &'static str = Box::leak(keys.replace("cmd-", "ctrl-").into_boxed_str());
    made.push((keys, k));
    k
}

/// Keys as the Mac's glyphs write them (⇧⌘H), as Windows writes them (Ctrl+Shift+H).
#[cfg(not(target_os = "macos"))]
pub fn platform_glyphs(shown: &str) -> String {
    let mut out = String::new();
    let mut mods: Vec<&str> = vec![];
    for c in shown.chars() {
        let m = match c {
            '⌃' | '⌘' => Some("Ctrl"),
            '⌥' => Some("Alt"),
            '⇧' => Some("Shift"),
            _ => None,
        };
        match m {
            Some(m) => mods.push(m),
            None => {
                // Ctrl first, as Windows orders them.
                mods.sort_by_key(|m| ["Ctrl", "Alt", "Shift"].iter().position(|x| x == m));
                mods.dedup();
                for m in mods.drain(..) {
                    out.push_str(m);
                    out.push('+');
                }
                out.push(c);
            }
        }
    }
    out
}

#[cfg(target_os = "macos")]
pub fn platform_glyphs(shown: &str) -> String {
    shown.to_string()
}

/// A shortcut's keys as the Mac writes them: `cmd-shift-n` is ⇧⌘N (Ctrl+Shift+N on Windows).
pub fn keys_of(keys: &str) -> String {
    platform_glyphs(&mac_keys_of(keys))
}

fn mac_keys_of(keys: &str) -> String {
    let parts: Vec<&str> = if let Some(m) = keys.strip_suffix("--") { m.split('-').chain(["-"]).collect() } else { keys.split('-').collect() };
    let (mods, key) = parts.split_at(parts.len() - 1);
    let mut shift = mods.contains(&"shift");
    let key = match key[0] {
        "?" | "}" | "{" => {
            shift = true;
            match key[0] {
                "?" => "/",
                "}" => "]",
                _ => "[",
            }
            .to_string()
        }
        "up" => "↑".into(),
        "down" => "↓".into(),
        "left" => "←".into(),
        "right" => "→".into(),
        "enter" => "↵".into(),
        "escape" => "⎋".into(),
        "backspace" => "⌫".into(),
        "tab" => "⇥".into(),
        "space" => "Space".into(),
        k => k.to_uppercase(),
    };
    let mut out = String::new();
    if mods.contains(&"ctrl") {
        out.push('⌃');
    }
    if mods.contains(&"alt") {
        out.push('⌥');
    }
    if shift {
        out.push('⇧');
    }
    if mods.contains(&"cmd") {
        out.push('⌘');
    }
    out + &key
}

/// A shortcut's keys as the sheet and the palette show them: the first two, each once.
pub fn shown_keys(s: &Shortcut) -> String {
    if let Some(k) = s.shown {
        return platform_glyphs(k);
    }
    let mut ks: Vec<String> = s.keys.iter().take(2).map(|k| keys_of(k)).collect();
    ks.dedup();
    ks.join("  ")
}

/// The keys a control shows beside it, by its name in the list (its first listing), so the
/// control and the sheet can't disagree.
pub fn keys_named(label: &str) -> &'static str {
    static SHOWN: std::sync::LazyLock<Vec<(&'static str, String)>> = std::sync::LazyLock::new(|| {
        shortcuts().iter().map(|s| (s.label, s.shown.map(platform_glyphs).unwrap_or_else(|| s.keys.first().map(|k| keys_of(k)).unwrap_or_default()))).collect()
    });
    SHOWN.iter().find(|(l, _)| *l == label).map(|(_, k)| k.as_str()).unwrap_or("")
}

/// The sheet's lines, by group: a name once in its group, the first keys it's listed with.
pub fn sheet_lines() -> Vec<(&'static str, Vec<(&'static str, String)>)> {
    let mut out: Vec<(&'static str, Vec<(&'static str, String)>)> = vec![];
    for s in shortcuts() {
        let keys = shown_keys(&s);
        if keys.is_empty() {
            continue;
        }
        match out.iter_mut().find(|(g, _)| *g == s.group) {
            Some((_, lines)) => {
                if !lines.iter().any(|(l, _)| *l == s.label) {
                    lines.push((s.label, keys));
                }
            }
            None => out.push((s.group, vec![(s.label, keys)])),
        }
    }
    out
}

/// Every key the app binds: the list's; ⌘2 to ⌘9 the spaces in Home's order, and a question's
/// options in its window; and the parts' own (copying, selecting, closing, the menu bar's).
/// Later ones win where two hold at once.
pub fn bindings() -> Vec<KeyBinding> {
    use ui_sdk::native::text_field;
    let mut out = vec![
        // ⌘C copies what's selected in a chat (a message picked copies itself, below) or a thread.
        key_binding("cmd-c", crate::chat::CopySelection, Some("Chat && !Picking")),
        key_binding("cmd-a", text_field::SelectAll, Some("Chat && !TextField")),
        // ⌘. stops a thread's running turn.
        key_binding("cmd-.", crate::thread::StopTurn, Some("Thread")),
        key_binding("cmd-c", crate::thread::CopyThread, Some("Thread && !TextField")),
        key_binding("cmd-a", text_field::SelectAll, Some("Thread && !TextField")),
        // Words with a selection of their own (an ask's, a widget's): theirs, not the column's
        // around them, which knows nothing of it.
        key_binding("cmd-c", text_field::Copy, Some("Selectable")),
        key_binding("cmd-a", text_field::SelectAll, Some("Selectable")),
        key_binding("cmd-c", text_field::Copy, Some("Reader && !TextField")),
    ];
    // F10 opens the menu bar's menus on Windows, as it opens a menu bar there.
    if cfg!(not(target_os = "macos")) {
        out.push(KeyBinding::new("f10", crate::menu::AppMenu, None));
    }
    for s in shortcuts() {
        for k in &s.keys {
            match &s.act {
                Act::Do(c) => out.push(key_binding(k, Do(c.clone()), s.context)),
                Act::Action(bind) => out.push(bind(k, s.context)),
                Act::Own => {}
            }
        }
    }
    const DIGITS: [&str; 9] = ["cmd-1", "cmd-2", "cmd-3", "cmd-4", "cmd-5", "cmd-6", "cmd-7", "cmd-8", "cmd-9"];
    for (i, k) in DIGITS.iter().enumerate() {
        if i > 0 {
            out.push(key_binding(k, Do(Command::Nth(i)), None));
        }
        out.push(key_binding(k, Choose(i + 1), Some("AskWindow")));
    }
    // In a field the caret would take ⌘↑ and ⌘↓: there they're still the spaces'.
    out.push(key_binding("cmd-up", Do(Command::Previous), Some("TextField")));
    out.push(key_binding("cmd-down", Do(Command::Next), Some("TextField")));
    out.push(key_binding("escape", Escape, Some("Switch")));
    out.extend([
        key_binding("escape", Escape, Some("Composer")),
        // Esc closes what floats (a select's list, a pick's, a confirm) before anything under it hears it.
        key_binding("escape", switch_ui::kit::Dismiss, Some("KitFloat")),
        key_binding("cmd-c", crate::reading::CopyWords, Some("Reading")),
        key_binding("cmd-a", text_field::SelectAll, Some("Reading")),
        key_binding("escape", crate::platform::windows::CloseOne, Some("OneThing")),
        // A field's own edits, so the Edit menu shows their keys (in a field they're its own).
        key_binding("cmd-z", text_field::Undo, Some("TextField")),
        key_binding("cmd-shift-z", text_field::Redo, Some("TextField")),
        key_binding("cmd-x", text_field::Cut, Some("TextField")),
        key_binding("cmd-c", text_field::Copy, Some("TextField")),
        key_binding("cmd-v", text_field::Paste, Some("TextField")),
        key_binding("cmd-a", text_field::SelectAll, Some("TextField")),
        key_binding("cmd-h", crate::menu::Hide, None),
        key_binding("cmd-alt-h", crate::menu::HideOthers, None),
        key_binding("cmd-w", crate::menu::CloseWindow, None),
        key_binding("cmd-m", crate::menu::Minimize, None),
        key_binding("ctrl-cmd-f", crate::menu::FullScreen, None),
        key_binding("cmd-alt-shift-v", crate::menu::PasteAndMatchStyle, None),
        key_binding("cmd-q", crate::Quit, None),
    ]);
    out
}

/// The space the window is in: a thread's space, or the space open (an archived one too); one not
/// yet known is Home, once the log has said so.
pub fn here(cx: &App) -> String {
    let page = Nav::entity(cx).read(cx).page.clone();
    let b = &model(cx).read(cx).brain;
    let at = page.space().to_string();
    if b.spaces.contains_key(&at) || !b.ready { at } else { HOME.into() }
}

/// Every live space as the boards nest them: Home, then each space and the spaces in it.
fn in_order(cx: &App) -> Vec<String> {
    let d = &model(cx).read(cx).derived;
    let mut out: Vec<String> = vec![];
    fn walk(id: &str, d: &crate::derive::Derived, out: &mut Vec<String>) {
        if out.iter().any(|x| x == id) {
            return;
        }
        out.push(id.to_string());
        for c in d.children.get(id).cloned().unwrap_or_default() {
            walk(&c, d, out);
        }
    }
    walk(HOME, d, &mut out);
    out
}

/// The space `by` places from the one open, in the boards' order, wrapping round.
fn step(by: isize, cx: &mut App) {
    let order = in_order(cx);
    let space = here(cx);
    let at = order.iter().position(|x| *x == space).map(|i| i as isize).unwrap_or(-1);
    let n = order.len() as isize;
    if n == 0 {
        return;
    }
    let to = order[((at + by + n) % n) as usize].clone();
    Nav::open(Page::Space(to), cx);
}

/// The running turn to stop: the thread open's, else the space's own.
fn running(cx: &App) -> Option<String> {
    let page = Nav::entity(cx).read(cx).page.clone();
    let b = &model(cx).read(cx).brain;
    let id = match &page {
        Page::Thread(t, _) => t.clone(),
        Page::Space(_) => format!("space:{}", here(cx)),
    };
    b.threads.get(&id).filter(|t| t.status == crate::brain::Status::Running).map(|t| t.id.clone())
}

pub fn run(c: &Command, window: &mut Window, cx: &mut App) {
    let page = Nav::entity(cx).read(cx).page.clone();
    let space = here(cx);
    let on_space = matches!(page, Page::Space(_));
    match c {
        Command::Find => Shell::update(cx, |s| s.finding = !s.finding),
        Command::Compose => crate::composer::toggle(None, cx),
        Command::FindIn => {
            if !on_space {
                Nav::open(Page::Space(space.clone()), cx);
            }
            // Each ⌘F puts the cursor in the bar (its autoFocus as it opens, focusFind once open).
            Shell::update(cx, |s| {
                s.searching_in = Some(space.clone());
                s.find_focus += 1;
            });
        }
        Command::Message | Command::Chat => {
            if !on_space {
                Nav::open(Page::Space(space), cx);
            }
            // On the next frame: a space just opened has drawn its box by then.
            window.on_next_frame(|window, cx| window.dispatch_action(Box::new(crate::app::ToBox), cx));
        }
        Command::Home => Nav::open(Page::Space(HOME.into()), cx),
        Command::Up => {
            if !on_space {
                Nav::open(Page::Space(space), cx);
            } else if space != HOME {
                let parent = model(cx).read(cx).brain.spaces.get(&space).and_then(|s| s.parent.clone()).unwrap_or_else(|| HOME.into());
                Nav::open(Page::Space(parent), cx);
            }
        }
        Command::Next => step(1, cx),
        Command::Previous => step(-1, cx),
        Command::Back => Nav::back(cx),
        Command::Forward => Nav::forward(cx),
        Command::Connections => crate::settings::open("connections", cx),
        Command::Memory => crate::settings::open("memory", cx),
        Command::System => crate::settings::open("system", cx),
        Command::Settings(section) => crate::settings::open(section, cx),
        Command::Shortcuts => Shell::update(cx, |s| s.shortcuts = !s.shortcuts),
        // Dictation answers it where it listens (`Do(Command::Dictate)` as a global action).
        Command::Dictate => {}
        Command::Stop => {
            if let Some(thread) = running(cx) {
                let _ = model(cx).update(cx, |m, cx| m.command("thread.stop", json!({ "thread": thread }), cx));
            }
        }
        Command::QuickReply => {
            if on_space {
                window.dispatch_action(Box::new(crate::app::Hints), cx);
            } else {
                Nav::open(Page::Space(space), cx);
                // On the next frame: the space just opened has laid its chat out by then.
                window.on_next_frame(|window, cx| window.dispatch_action(Box::new(crate::app::Hints), cx));
            }
        }
        Command::Space(id) => Nav::open(Page::Space(id.clone()), cx),
        Command::Nth(n) => {
            let top = model(cx).read(cx).derived.children.get(HOME).cloned().unwrap_or_default();
            if let Some(id) = top.get(n - 1) {
                Nav::open(Page::Space(id.clone()), cx);
            }
        }
        Command::Sidebar => window.dispatch_action(Box::new(crate::app::ToRail), cx),
        Command::Widgets => window.dispatch_action(Box::new(crate::app::ToWidgets), cx),
        Command::NewSpace => Shell::update(cx, |s| {
            s.finding = true;
            s.making = true;
        }),
        Command::Attach => {
            if !on_space {
                Nav::open(Page::Space(space), cx);
            }
            window.on_next_frame(|window, cx| window.dispatch_action(Box::new(crate::app::AttachFiles), cx));
        }
        Command::TextSize(by) => {
            use crate::theme::Held;
            use switch_ui::theme::Size;
            let mut t = Held::theme(cx);
            t.size = match (by, t.size) {
                (0, _) => Size::Default,
                (1, Size::Small) => Size::Default,
                (1, _) => Size::Large,
                (_, Size::Large) => Size::Default,
                _ => Size::Small,
            };
            Held::set(t, cx);
        }
        Command::Appearance => {
            use crate::theme::Held;
            use switch_ui::theme::Appearance;
            let mut t = Held::theme(cx);
            t.appearance = if switch_ui::look::Look::get(cx).dark { Appearance::Light } else { Appearance::Dark };
            Held::set(t, cx);
        }
        Command::Rename(id) => {
            let id = id.clone().unwrap_or_else(|| space.clone());
            if id == HOME {
                return;
            }
            Nav::open(Page::Space(id.clone()), cx);
            Shell::start_rename(&id, cx);
        }
        Command::Split(id) => spaces::split(id.as_deref().unwrap_or(&space), cx),
        Command::Archive(id) => {
            let id = &id.clone().unwrap_or_else(|| space.clone());
            if id == HOME {
                return;
            }
            spaces::archive(id, true, cx);
            if *id == space {
                let parent = model(cx).read(cx).brain.spaces.get(id).and_then(|s| s.parent.clone()).unwrap_or_else(|| HOME.into());
                Nav::open(Page::Space(parent), cx);
            }
        }
        Command::Unarchive(id) => spaces::archive(id, false, cx),
        Command::Move(id, to) => spaces::move_to(id, to.as_deref(), cx),
        Command::CopyLink(id) => spaces::copy_link(id.as_deref().unwrap_or(&space), cx),
        Command::Link(url) => crate::links::when_ready(url.clone(), cx),
        Command::Terminal => {
            crate::terminal::open(crate::terminal::session::Start::default(), cx);
        }
        Command::PinTerminal(id) => {
            let to = id.clone().unwrap_or(space);
            crate::terminal::pin(&to, crate::terminal::session::Start::default(), None, cx);
            if !on_space {
                Nav::open(Page::Space(to), cx);
            }
        }
    }
}
