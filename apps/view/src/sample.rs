//! Every part once or more, with words that are nobody's: what a client draws to check itself, and
//! the same picture in both apps. `cargo run --example sample` prints it as JSON.

use serde_json::{Value, json};

use crate::ui::{Base, Drawing, Family, Frame, Ink, Op};
use crate::view::*;

/// Groups of samples, each under its name.
pub fn groups() -> Vec<(&'static str, Vec<View>)> {
    vec![
        ("Lines", lines()),
        ("Words", words()),
        ("Layout", layout()),
        ("Keys", keys()),
        ("Controls", controls()),
        ("Fields", fields()),
        ("Opens", opens()),
        ("Lists", lists()),
        ("Meters", meters()),
        ("Charts", charts()),
        ("Media", media()),
    ]
}

/// The same with every Popup, Modal and Toast open.
pub fn opened() -> View {
    fn open(v: &mut View) {
        match &mut v.part {
            Part::Popup { open, .. } | Part::Modal { open, .. } | Part::Toast { open, .. } => *open = true,
            _ => {}
        }
        v.kids.iter_mut().for_each(open);
    }
    let mut all = all();
    open(&mut all);
    all
}

/// One tree of them all, a heading over each group.
pub fn all() -> View {
    let kids = groups().into_iter().map(|(name, kids)| {
        let mut inside = vec![View::words(format!("{name}.head"), name, 15., 20.).inset(8.)];
        inside.extend(kids);
        View::down(name, 0., inside).edge(2, Weight::Section)
    });
    View::down("sample", 0., kids.collect())
}

impl View {
    pub fn new(id: impl Into<String>, part: Part) -> View {
        View { id: id.into(), part, style: Style::default(), on: On::default(), said: Said::default(), tip: None, kids: vec![] }
    }

    pub fn down(id: impl Into<String>, gap: f32, kids: Vec<View>) -> View {
        View { kids, ..View::new(id, Part::Flow { dir: Dir::Down, gap, line_gap: 0., align: Align::Stretch, justify: Justify::Start, wrap: false }) }
    }

    pub fn across(id: impl Into<String>, gap: f32, kids: Vec<View>) -> View {
        View { kids, ..View::new(id, Part::Flow { dir: Dir::Across, gap, line_gap: 0., align: Align::Center, justify: Justify::Start, wrap: false }) }
    }

    pub fn words(id: impl Into<String>, words: impl Into<String>, size: f32, line: f32) -> View {
        View::new(id, Part::Text(Text { runs: vec![Run { t: words.into(), ..Run::default() }], size, line, weight: 400, ..Text::default() }))
    }

    pub fn style(mut self, f: impl FnOnce(&mut Style)) -> View {
        f(&mut self.style);
        self
    }

    pub fn on(mut self, f: impl FnOnce(&mut On)) -> View {
        f(&mut self.on);
        self
    }

    pub fn said(mut self, f: impl FnOnce(&mut Said)) -> View {
        f(&mut self.said);
        self
    }

    /// A house line along an edge (0 top, 1 right, 2 bottom, 3 left).
    pub fn edge(mut self, side: usize, weight: Weight) -> View {
        self.style.paint.lines[side] = Some(Edge { weight, ink: None });
        self
    }

    /// Words inset from the cell's edges, as a line's are.
    pub fn inset(self, y: f32) -> View {
        self.style(|s| s.pad = [y, 8., y, 8.])
    }
}

const INK2: &str = "#555555";
const PATH: &str = "M12 5v14M5 12h14";

fn run(t: &str) -> Run {
    Run { t: t.into(), ..Run::default() }
}

fn text(id: &str, words: &str) -> View {
    View::words(id, words, 13., 16.)
}

fn icon(id: &str, name: &str, path: &str) -> View {
    View::new(id, Part::Icon { name: name.into(), path: path.into(), size: 14., ink: None, solid: false })
}

fn opts(words: &[&str]) -> Vec<Opt> {
    words.iter().map(|w| Opt { value: w.to_lowercase(), label: w.to_string(), ..Opt::default() }).collect()
}

fn line(label: &str) -> Part {
    row(label, |_| {})
}

fn quiet(id: &str, words: &str) -> View {
    View::new(id, Part::Text(Text { runs: vec![run(words)], size: 11., line: 14., weight: 400, ink: Some(INK2.into()), lines: 1, ..Text::default() }))
}

fn row(label: &str, f: impl FnOnce(&mut Row)) -> Part {
    let mut r = Row { label: label.into(), ..Row::default() };
    f(&mut r);
    Part::Row(r)
}

fn lines() -> Vec<View> {
    let mut held = View::new("row.held", row("Printer 2", |r| {
        r.mark = Some(Mark::Running);
        r.detail = "Bracket, layer 41 of 120".into();
        r.values = vec!["215°".into(), "60°".into()];
        r.progress = Some(34.);
        r.ends = Some(4_102_444_800_000.);
    }));
    held.kids = vec![pick("row.pick.1", "PLA", Some("#1e5ac8"), true), pick("row.pick.2", "PETG", Some("#101010"), false), pick("row.pick.3", "Empty", None, false)];
    // An agenda's line and what's playing, as Jot composes them.
    let slot = View::across("slot", 8., vec![
        quiet("slot.time", "9:30 AM").style(|s| {
            s.w = Some(Len::Pt(68.));
            s.keep = true;
        }),
        View::new("slot.mark", Part::Mark { mark: Mark::Running, size: 14. }),
        text("slot.title", "A long title for a line that has less room than its words need").lines(1).style(|s| s.grow = 1.),
    ]).inset(4.).edge(2, Weight::Hair);
    let playing = View::down("playing", 6., vec![
        View::across("playing.row", 8., vec![
            View::new("playing.art", Part::Swatch { color: Some("#1e5ac8".into()), size: 40., chosen: false, square: true }),
            View::down("playing.words", 2., vec![text("playing.title", "A song").lines(1), quiet("playing.by", "Its singer")]).style(|s| s.grow = 1.),
            only("playing.back", "Back"),
            only("playing.pause", "Pause"),
            only("playing.next", "Next"),
        ]),
        View::new("playing.at", Part::Meter { label: String::new(), fill: 0.28, figure: String::new(), unit: String::new(), cells: 0, alert: false, ink: None, waiting: false }),
    ]).inset(6.);
    vec![
        View::new("pair", Part::Pair { label: "Memory".into(), value: "14.2 of 16 GB".into(), alert: true }),
        View::new("pair.plain", Part::Pair { label: "Uptime".into(), value: "12 days".into(), alert: false }),
        View::new("row", row("Backup", |r| {
            r.mark = Some(Mark::Warn);
            r.detail = "Disk is almost full".into();
            r.note = "The backup disk has 2.1 GB left and the last run needed 3".into();
            r.alert = true;
            r.values = vec!["98%".into()];
        })),
        held,
        View::new("row.link", row("Release notes", |r| {
            r.detail = "Opens a page".into();
            r.href = "https://example.com".into();
        })),
        View::new("tick", Part::Tick { label: "Water the plants".into(), detail: "today".into(), done: false, busy: false, error: String::new() }),
        View::new("tick.done", Part::Tick { label: "Take out the bins".into(), detail: String::new(), done: true, busy: false, error: String::new() }),
        View::new("tick.error", Part::Tick { label: "Book the van".into(), detail: String::new(), done: false, busy: false, error: "The list is locked".into() }),
        View::new("entry", Part::Entry { placeholder: "Add a step…".into(), busy: false, error: String::new(), seq: 0 }),
        slot,
        playing,
    ]
}

fn pick(id: &str, label: &str, swatch: Option<&str>, strong: bool) -> View {
    let color = |hex: &str, name: &str| Opt { value: hex.into(), label: name.into(), swatch: Some(format!("#{hex}")), ..Opt::default() };
    View::new(id, Part::Pick(Pick {
        label: label.into(),
        swatch: swatch.map(str::to_string),
        title: "Slot".into(),
        strong,
        packed: true,
        groups: vec![
            PickGroup { key: "type".into(), choices: opts(&["PLA", "PETG", "TPU"]), now: "pla".into(), ..PickGroup::default() },
            PickGroup { key: "color".into(), choices: vec![color("000000", "Black"), color("ffffff", "White"), color("1e5ac8", "Blue"), color("d42a1f", "Red")], swatches: true, custom: true, now: "1e5ac8".into(), ..PickGroup::default() },
        ],
        ..Pick::default()
    }))
}

fn words() -> Vec<View> {
    let rich = Text {
        runs: vec![
            run("Plain, "),
            Run { bold: true, ..run("strong") },
            run(", "),
            Run { italic: true, ..run("slanted") },
            run(", "),
            Run { strike: true, ..run("gone") },
            run(", "),
            Run { mark: true, ..run("lit") },
            run(", "),
            Run { code: true, ..run("code") },
            run(" and "),
            Run { href: Some("https://example.com".into()), ..run("a link") },
            run(", in words long enough to take more than one line where there's little room for them."),
        ],
        size: 14.,
        line: 20.,
        weight: 400,
        select: true,
        ..Text::default()
    };
    vec![
        View::new("rich", Part::Text(rich)).inset(6.),
        View::new("big", Part::Text(Text { runs: vec![run("$12,480")], size: 26., line: 32., weight: 600, ..Text::default() })).inset(4.),
        View::new("quiet", Part::Text(Text { runs: vec![run("Supporting words, cut at one line when they don't fit in the room they have")], size: 12., line: 16., weight: 400, ink: Some(INK2.into()), lines: 1, ..Text::default() })).inset(4.),
        View::new("mono", Part::Text(Text { runs: vec![run("npm run build")], size: 12., line: 16., weight: 400, face: Face::Mono, ..Text::default() })).inset(4.),
        View::new("sign", Part::Text(Text { runs: vec![run("WORKSHOP")], size: 22., line: 22., weight: 700, face: Face::Sign, ..Text::default() })).inset(4.),
        View::across("marks", 10., [Mark::Running, Mark::Needs, Mark::Stop, Mark::Warn, Mark::Done, Mark::Spin, Mark::Paused].into_iter().enumerate().map(|(i, mark)| View::new(format!("mark.{i}"), Part::Mark { mark, size: 14. })).collect()).inset(6.),
        View::across("swatches", 8., vec![
            View::new("swatch", Part::Swatch { color: Some("#1e5ac8".into()), size: 12., chosen: false, square: false }),
            View::new("swatch.chosen", Part::Swatch { color: Some("#ffffff".into()), size: 12., chosen: true, square: false }),
            View::new("swatch.none", Part::Swatch { color: None, size: 12., chosen: false, square: true }),
            icon("icon", "plus", PATH),
        ]).inset(6.),
        View::new("markdown", Part::Markdown { md: "# A heading\n\nWords with **weight**, a [link](https://example.com) and a list:\n\n- one\n- two\n\n> Said by someone.\n\n| Day | Hours |\n| --- | ---: |\n| Mon | 3 |\n| Tue | 5 |\n".into() }).inset(6.),
        View::new("code", Part::Code { code: "fn main() {\n    println!(\"hello\");\n}".into(), lang: "rust".into() }).inset(6.),
    ]
}

fn cell(id: &str, words: &str) -> View {
    View::down(id, 2., vec![View::words(format!("{id}.t"), words, 13., 16.), View::new(format!("{id}.s"), Part::Text(Text { runs: vec![run("beneath")], size: 11., line: 14., weight: 400, ink: Some(INK2.into()), ..Text::default() }))]).inset(6.)
}

fn layout() -> Vec<View> {
    let mut grid = View::new("grid", Part::Grid { most: 3, least: 140., gap: 0., ruled: true });
    grid.kids = (0..5).map(|i| cell(&format!("grid.{i}"), &format!("Cell {}", i + 1))).collect();
    let mut wrap = View::new("wrap", Part::Flow { dir: Dir::Across, gap: 6., line_gap: 6., align: Align::Center, justify: Justify::Start, wrap: true }).inset(6.);
    wrap.kids = ["Lisbon", "Porto", "Faro", "Braga", "Coimbra", "Évora", "Aveiro", "Setúbal", "Funchal"].iter().enumerate().map(|(i, w)| {
        let mut v = View::down(format!("wrap.{i}"), 0., vec![View::words(format!("wrap.{i}.t"), *w, 12., 16.)]);
        v.style.pad = [2., 6., 2., 6.];
        v.style.radius = 4.;
        v.style.paint.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Hair, ink: None }));
        v
    }).collect();
    let mut over = View::new("over", Part::Over).style(|s| {
        s.h = Some(Len::Pt(72.));
        s.paint.bg = Some("#1e5ac8".into());
        s.clip = true;
    });
    over.kids = vec![View::words("over.t", "On top, at its foot", 13., 16.).style(|s| {
        s.place = Some(Place { bottom: Some(Len::Pt(8.)), left: Some(Len::Pt(8.)), ..Place::default() });
        s.paint.fg = Some("#ffffff".into());
    })];
    let mut pile = View::new("pile", Part::Over);
    pile.kids = vec![View::words("pile.low", "Behind, a line high", 13., 16.).inset(6.), View::down("pile.high", 0., vec![]).style(|s| {
        s.h = Some(Len::Pt(48.));
        s.paint.bg = Some("#8a8a8a22".into());
    })];
    let share = |id: &str, w: &str, grow: f32| View::words(id, w, 13., 16.).style(|s| {
        s.grow = grow;
        s.pad = [6., 8., 6., 8.];
        s.paint.bg = Some("#8a8a8a22".into());
    });
    let mut scroll = View::new("scroll", Part::Scroll { axis: Axis::Down, stick: true }).style(|s| s.h = Some(Len::Pt(72.)));
    scroll.kids = vec![View::down("scroll.in", 0., (1..=12).map(|i| View::new(format!("scroll.{i}"), line(&format!("Line {i}")))).collect())];
    vec![
        View::across("shares", 4., vec![share("share.1", "One share", 1.), share("share.2", "Two shares", 2.), View::words("share.3", "Its own", 13., 16.)]).inset(6.),
        View::across("between", 0., vec![text("between.1", "Start"), text("between.2", "End")]).inset(6.).style(|_| {}).justify(Justify::Between),
        grid,
        wrap,
        over,
        pile,
        View::new("rule", Part::Rule { weight: Weight::Section, down: false }),
        scroll,
    ]
}

impl View {
    fn lines(mut self, most: u16) -> View {
        if let Part::Text(t) = &mut self.part {
            t.lines = most;
        }
        self
    }

    fn justify(mut self, to: Justify) -> View {
        if let Part::Flow { justify, .. } = &mut self.part {
            *justify = to;
        }
        self
    }
}

fn key(id: &str, look: KeyLook, words: &str) -> View {
    let mut v = View::new(id, Part::Key { look, size: KeySize::Regular, latched: false, busy: false });
    v.kids = vec![text(&format!("{id}.t"), words)];
    v
}

/// A key of a glyph alone, its words for a screen reader and its tip.
fn only(id: &str, words: &str) -> View {
    let mut v = View::new(id, Part::Key { look: KeyLook::Flat, size: KeySize::Small, latched: false, busy: false }).said(|s| s.label = words.into());
    v.kids = vec![icon(&format!("{id}.i"), "plus", PATH)];
    v.tip = Some(words.into());
    v
}

fn keys() -> Vec<View> {
    let mut latched = key("key.latched", KeyLook::Key, "Latched");
    latched.part = Part::Key { look: KeyLook::Key, size: KeySize::Regular, latched: true, busy: false };
    let mut busy = key("key.busy", KeyLook::Key, "Busy");
    busy.part = Part::Key { look: KeyLook::Key, size: KeySize::Regular, latched: false, busy: true };
    let mut glyph = key("key.icon", KeyLook::Key, "Add");
    glyph.kids.insert(0, icon("key.icon.i", "plus", PATH));
    vec![
        View::across("keys", 8., vec![
            key("key", KeyLook::Key, "Key"),
            key("key.go", KeyLook::Go, "Approve"),
            key("key.flat", KeyLook::Flat, "Cancel"),
            key("key.danger", KeyLook::Danger, "Delete"),
            glyph,
            latched,
            busy,
            key("key.off", KeyLook::Key, "Off").said(|s| s.off = true),
            only("key.only", "Add one"),
        ]).inset(8.).wraps(),
        key("key.hold", KeyLook::Danger, "Hold to delete").on(|o| o.hold = Some(1200)).style(|s| s.margin = [0., 8., 8., 8.]),
    ]
}

impl View {
    fn wraps(mut self) -> View {
        if let Part::Flow { wrap, line_gap, .. } = &mut self.part {
            *wrap = true;
            *line_gap = 8.;
        }
        self
    }
}

fn labelled(id: &str, control: Part, words: &str) -> View {
    View::across(id, 8., vec![View::new(format!("{id}.c"), control).said(|s| s.label = words.into()), text(&format!("{id}.t"), words)]).inset(4.)
}

fn controls() -> Vec<View> {
    vec![
        labelled("switch.on", Part::Switch { value: true }, "Wi-Fi"),
        labelled("switch.off", Part::Switch { value: false }, "Bluetooth"),
        labelled("check.on", Part::Check { value: true, mixed: false, round: false }, "Terms"),
        labelled("check.mixed", Part::Check { value: false, mixed: true, round: false }, "Some of them"),
        labelled("radio.on", Part::Check { value: true, mixed: false, round: true }, "Overnight"),
        labelled("radio.off", Part::Check { value: false, mixed: false, round: true }, "Standard"),
        View::new("slider", Part::Slider { label: "Nights".into(), figure: "5".into(), min: 1., max: 14., step: Some(1.), value: 5., ticks: vec![(1., "1".into()), (7., "7".into()), (14., "14".into())] }),
        View::new("segmented", Part::Segmented { options: opts(&["Price", "Rating", "Distance"]), value: "rating".into(), strip: false }).inset(6.),
        View::new("tabs", Part::Segmented { options: opts(&["Overview", "Activity", "Files"]), value: "overview".into(), strip: true }),
        View::new("select", Part::Select { options: opts(&["Single", "Double", "Suite"]), value: vec!["double".into()], placeholder: String::new(), many: false, find: false }).inset(4.),
        View::new("select.find", Part::Select { options: (1..=40).map(|i| Opt { value: format!("city-{i}"), label: format!("City {i}"), group: if i < 20 { "North".into() } else { "South".into() }, ..Opt::default() }).collect(), value: vec![], placeholder: "Pick a city".into(), many: false, find: true }).inset(4.),
        View::new("select.many", Part::Select { options: opts(&["Mon", "Tue", "Wed"]), value: vec!["mon".into(), "wed".into()], placeholder: "Days".into(), many: true, find: false }).inset(4.),
        View::new("when", Part::When { value: "2026-12-24".into(), date: true, time: false, min: String::new(), max: String::new(), placeholder: String::new(), cycle: 0, seconds: false }).inset(4.),
        View::new("when.time", Part::When { value: String::new(), date: false, time: true, min: String::new(), max: String::new(), placeholder: "Pick a time".into(), cycle: 0, seconds: false }).inset(4.),
        View::new("when.clock", Part::When { value: "17:04:30".into(), date: false, time: true, min: String::new(), max: String::new(), placeholder: String::new(), cycle: 24, seconds: true }).inset(4.),
        View::new("wheel", Part::Wheel { options: (0..24).map(|h| Opt { value: h.to_string(), label: format!("{h:02}"), ..Opt::default() }).collect(), value: "9".into() }),
    ]
}

fn fields() -> Vec<View> {
    let field = |f: Field| Part::Field(Field { lines: if f.lines == (0, 0) { (1, 1) } else { f.lines }, ..f });
    vec![
        View::new("field", field(Field { placeholder: "you@example.com".into(), kind: FieldKind::Email, fills: "email".into(), ..Field::default() })).inset(4.),
        View::new("field.full", field(Field { value: "Lisbon".into(), ..Field::default() })).inset(4.),
        View::new("field.secret", field(Field { value: "hunter2".into(), kind: FieldKind::Secret, ..Field::default() })).inset(4.),
        View::new("field.long", field(Field { placeholder: "A line about you".into(), lines: (3, 8), long: true, most: Some(280), ..Field::default() })).inset(4.),
        View::new("field.bare", field(Field { placeholder: "Search…".into(), kind: FieldKind::Search, bare: true, ..Field::default() })),
        View::new("field.off", field(Field { value: "Not now".into(), ..Field::default() })).inset(4.).said(|s| s.off = true),
    ]
}

fn opens() -> Vec<View> {
    let items = vec![
        MenuItem { id: "rename".into(), label: "Rename".into(), keys: "⌘R".into(), ..MenuItem::default() },
        MenuItem { id: "pin".into(), label: "Pinned".into(), on: Some(true), ..MenuItem::default() },
        MenuItem { id: "move".into(), label: "Move to".into(), items: vec![MenuItem { id: "move.a".into(), label: "Kitchen".into(), ..MenuItem::default() }, MenuItem { id: "move.b".into(), label: "Hall".into(), ..MenuItem::default() }], ..MenuItem::default() },
        MenuItem::default(),
        MenuItem { id: "delete".into(), label: "Delete".into(), danger: true, ..MenuItem::default() },
    ];
    let mut menu = View::new("menu", Part::Menu { items: items.clone(), context: false });
    menu.kids = vec![key("menu.key", KeyLook::Key, "Actions")];
    let mut popup = View::new("popup", Part::Popup { open: false, side: Side::Bottom, align: Align::Start, hover: false, match_width: false, delay: 0 });
    popup.kids = vec![key("popup.key", KeyLook::Key, "Filters"), View::down("popup.in", 6., vec![text("popup.t", "What's in it"), key("popup.done", KeyLook::Go, "Done")]).inset(8.)];
    let mut modal = View::new("modal", Part::Modal { open: false, kind: ModalKind::Dialog, title: "Edit profile".into(), detail: "Saved to your account".into(), snap: vec![], free: false });
    modal.kids = vec![View::words("modal.t", "Its words and controls.", 13., 16.).inset(8.)];
    let mut swipe = View::new("swipe", Part::Swipe { end: vec![MenuItem { id: "archive".into(), label: "Archive".into(), ..MenuItem::default() }, MenuItem { id: "delete".into(), label: "Delete".into(), danger: true, ..MenuItem::default() }], start: vec![] });
    swipe.kids = vec![View::new("swipe.row", line("Slide me aside"))];
    let mut toast = View::new("toast", Part::Toast { open: false, ms: 5000 });
    toast.kids = vec![View::across("toast.in", 8., vec![text("toast.t", "Saved"), key("toast.undo", KeyLook::Flat, "Undo")])];
    let mut pager = View::new("pager", Part::Pager { index: 1, per: 1, down: false });
    pager.kids = (1..=3).map(|i| cell(&format!("pager.{i}"), &format!("Page {i}"))).collect();
    vec![View::across("opens", 8., vec![menu, popup]).inset(6.), swipe, pager, modal, toast]
}

fn lists() -> Vec<View> {
    let item = |i: usize, picked: bool| {
        let mut v = View::across(format!("list.{i}"), 8., vec![icon(&format!("list.{i}.i"), "plus", PATH), text(&format!("list.{i}.t"), &format!("Item {i}")).style(|s| s.grow = 1.), View::words(format!("list.{i}.d"), format!("{} min", i * 3), 11., 14.)]).inset(4.).edge(2, Weight::Hair);
        v.on.press = true;
        v.on.item = i.to_string();
        v.on.focus = Some(if picked { Focus::Tab } else { Focus::Quiet });
        v.said = Said { role: Some(Role::Option), picked: Some(picked), ..Said::default() };
        if picked {
            v.style.paint.bg = Some("#8a8a8a22".into());
        }
        v
    };
    let mut list = View::down("list", 0., (1..=4).map(|i| item(i, i == 2)).collect());
    list.on.keys = ["ArrowUp", "ArrowDown", "Home", "End"].iter().map(|k| k.to_string()).collect();
    list.on.letters = true;
    list.on.sort = Some(Sort { axis: Axis::Down, group: String::new(), nest: false });
    list.said.role = Some(Role::ListBox);
    vec![list]
}

fn meters() -> Vec<View> {
    let meter = |label: &str, fill: f32, figure: &str, unit: &str, cells: u32, alert: bool| Part::Meter { label: label.into(), fill, figure: figure.into(), unit: unit.into(), cells, alert, ink: None, waiting: false };
    vec![
        View::new("meter", meter("Disk", 0.62, "62", "%", 0, false)),
        View::new("meter.cells", meter("Load", 0.3, "2.4", "", 20, false)),
        View::new("meter.alert", meter("Memory", 0.94, "15.1", " GB", 20, true)),
        View::new("meter.bare", meter("", 0.4, "", "", 0, false)),
        View::new("meter.waiting", Part::Meter { label: "Uploading".into(), fill: 0., figure: String::new(), unit: String::new(), cells: 0, alert: false, ink: None, waiting: true }),
    ]
}

fn charts() -> Vec<View> {
    let days: Vec<String> = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].iter().map(|d| d.to_string()).collect();
    let series = |name: &str, v: &[f64]| Series { name: name.into(), values: v.iter().map(|n| Some(*n)).collect(), ink: None };
    let two = vec![series("Walk", &[3., 5., 2., 8., 6., 11., 9.]), series("Run", &[1., 0., 4., 2., 5., 7., 3.])];
    let mut gap = two.clone();
    gap[0].values[2] = None;
    let chart = |id: &str, c: Chart| View::new(id, Part::Chart(c)).inset(6.);
    let km = || Shown { suffix: " km".into(), ..Shown::default() };
    vec![
        chart("bars", Chart::Bars { labels: days.clone(), series: two.clone(), stacked: false, horizontal: false, shown: km() }),
        chart("bars.stacked", Chart::Bars { labels: days.clone(), series: two.clone(), stacked: true, horizontal: false, shown: Shown { lit: Some(5), ..km() } }),
        chart("bars.across", Chart::Bars { labels: days.clone(), series: two[..1].to_vec(), stacked: false, horizontal: true, shown: Shown { figures: true, ..km() } }),
        chart("lines", Chart::Lines { labels: days.clone(), at: vec![], ticks: None, series: gap, filled: false, stacked: false, shown: Shown { limit: Some(10.), max: Some(12.), ..km() } }),
        chart("area", Chart::Lines { labels: days, at: vec![], ticks: None, series: two, filled: true, stacked: true, shown: km() }),
        chart("spark", Chart::Spark { values: [4., 6., 5., 9., 7., 12., 10.].iter().map(|n| Some(*n)).collect(), ink: None, filled: true }),
        chart("donut", Chart::Donut { slices: [("Rent", 1200.), ("Food", 430.), ("Travel", 260.), ("Fun", 140.)].iter().map(|(l, v)| Slice { label: l.to_string(), value: *v }).collect(), shown: Shown { prefix: "$".into(), ..Shown::default() } }),
        chart("points", Chart::Points { series: vec![Points { name: "Cars".into(), points: (0..24).map(|i| (60. + f64::from(i) * 7., 48. - f64::from(i) * 1.3 + f64::from(i % 5), 1.)).collect() }], x_label: "Power".into(), y_label: "Range".into(), shown: Shown::default() }),
        chart("histogram", Chart::Histogram { values: (0..200).map(|i| f64::from((i * 37) % 101) + f64::from((i * 13) % 47)).collect(), bins: Some(12), shown: Shown::default() }),
        chart("days", Chart::Days { days: (1..=28).map(|d| Day { date: format!("2026-11-{d:02}"), value: f64::from((d * 7) % 11) }).collect(), steps: vec![], shown: Shown { suffix: " km".into(), ..Shown::default() } }),
    ]
}

fn media() -> Vec<View> {
    let picture = |id: &str, ink: &str| View::new(id, Part::Image { src: format!("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='200'%3E%3Crect width='320' height='200' fill='%23{ink}'/%3E%3C/svg%3E"), fit: Fit::Cover, alt: "A plain picture".into(), turn: Turn::default() });
    let mut strip = View::new("gallery", Part::Gallery { slider: false, index: 0, ratio: None });
    strip.kids = vec![picture("gallery.1", "1e5ac8"), picture("gallery.2", "d42a1f"), picture("gallery.3", "00744a")];
    let mut slider = View::new("gallery.slider", Part::Gallery { slider: true, index: 1, ratio: None });
    slider.kids = vec![picture("slider.1", "1e5ac8"), picture("slider.2", "d42a1f"), picture("slider.3", "00744a")];
    let mut feed = View::new("feed", Part::Feed(Feed { tool: "camera".into(), args: json!({ "printer": "one" }), every: 1000, ratio: 16. / 9., label: "Camera".into(), ..Feed::default() }));
    feed.kids = vec![
        View::new("feed.row", row("Printer 1", |r| {
            r.mark = Some(Mark::Running);
            r.detail = "Bracket".into();
        })),
        View::across("feed.band", 0., vec![pick("feed.pick.1", "PLA", Some("#1e5ac8"), true), pick("feed.pick.2", "PETG", Some("#ffffff"), false)]),
    ];
    vec![
        picture("picture", "6250d6"),
        strip,
        slider,
        feed,
        View::new("canvas", Part::Canvas { seq: 0 }).style(|s| s.h = Some(Len::Pt(160.))),
        View::new("shader", Part::Shader { wgsl: WGSL.into(), msl: MSL.into() }).style(|s| s.h = Some(Len::Pt(120.))),
        View::new("html", Part::Html { html: "<p>Words in <b>HTML</b>, <a href=\"https://example.com\">a link</a>.</p>".into() }),
        View::new("audio", Part::Audio { src: "https://example.com/a.mp3".into(), title: "Episode 12".into(), by: "Its show".into() }),
        View::new("model", Part::Model(Model { src: wedge(), name: "Wedge".into(), material: "pla_matte".into(), color: Some("#1e5ac8".into()), layer: Some(0.2), up: "z".into(), ..Model::default() })),
        View::new("model.building", Part::Model(Model { name: "Bracket".into(), busy: true, ..Model::default() })),
        View::new("model.wrong", Part::Model(Model { name: "Bracket".into(), error: "The wall is thinner than the nozzle".into(), ..Model::default() })),
        View::new("video", Part::Video { src: "https://example.com/tour.mp4".into(), poster: PLATE.into(), captions: String::new(), title: "A look round".into(), autoplay: false, muted: true, again: true }),
        View::new("widget", Part::Widget { app: "clock".into(), name: "timers".into(), input: json!({ "which": "kitchen" }) }),
        View::new("diff", Part::Diff {
            title: "Lease".into(),
            before: "May".into(),
            after: "June".into(),
            added: Some(4.),
            removed: Some(3.),
            prose: true,
            rows: Value::Array(vec![json!({ "k": "=", "t": "Terms", "s": "h2" }), json!({ "k": "~", "p": [["The rent is ", 0], ["900", -1], ["950", 1], [" a month.", 0]] }), json!({ "k": "-", "t": "No pets." }), json!({ "k": "+", "t": "One cat is fine." })]),
        }),
    ]
}

/// A picture in its own address.
const PLATE: &str = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='180'%3E%3Crect width='320' height='180' fill='%2300744a'/%3E%3C/svg%3E";

/// A solid in its own address: a ramp, as an STL in words.
fn wedge() -> String {
    let corners = [[0, 0, 0], [40, 0, 0], [40, 24, 0], [0, 24, 0], [0, 0, 18], [0, 24, 18]];
    let faces = [[0, 2, 1], [0, 3, 2], [0, 1, 4], [3, 5, 2], [1, 2, 5], [1, 5, 4], [0, 4, 5], [0, 5, 3]];
    let face = |f: &[usize; 3]| {
        let corner = |k: &usize| format!("vertex {} {} {}\n", corners[*k][0], corners[*k][1], corners[*k][2]);
        format!("facet normal 0 0 0\nouter loop\n{}endloop\nendfacet\n", f.iter().map(corner).collect::<String>())
    };
    let stl = format!("solid ramp\n{}endsolid ramp\n", faces.iter().map(face).collect::<String>());
    format!("data:model/stl,{}", stl.replace(' ', "%20").replace('\n', "%0A"))
}

const WGSL: &str = "struct U { res: vec2f, mouse: vec2f, time: f32 }
@group(0) @binding(0) var<uniform> u: U;
@vertex fn sh_vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32((i << 1u) & 2u) * 2.0 - 1.0, f32(i & 2u) * 2.0 - 1.0, 0.0, 1.0); }
@fragment fn sh_fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let uv = vec2f(pos.x / u.res.x, 1.0 - pos.y / u.res.y);
  return vec4f(uv, 0.5 + 0.5 * sin(u.time), 1.0);
}
";
const MSL: &str = "#include <metal_stdlib>
using namespace metal;
struct U { float2 res; float2 mouse; float time; };
vertex float4 sh_vs(uint i [[vertex_id]]) { return float4(float((i << 1) & 2) * 2.0 - 1.0, float(i & 2) * 2.0 - 1.0, 0.0, 1.0); }
fragment float4 sh_fs(float4 pos [[position]], constant U& u [[buffer(0)]]) {
  float2 uv = float2(pos.x / u.res.x, 1.0 - pos.y / u.res.y);
  return float4(uv, 0.5 + 0.5 * sin(u.time), 1.0);
}
";

/// A drawing with each op and each ink: a dial, its hand turning once a minute.
pub fn drawing(frame: &Frame) -> Drawing {
    let (cx, cy, r) = (frame.w / 2., frame.h / 2., frame.h.min(frame.w) / 2. - 8.);
    let round = |r: f32| {
        let k = r * 0.552_284_8;
        vec![0., cx + r, cy, 2., cx + r, cy + k, cx + k, cy + r, cx, cy + r, 2., cx - k, cy + r, cx - r, cy + k, cx - r, cy, 2., cx - r, cy - k, cx - k, cy - r, cx, cy - r, 2., cx + k, cy - r, cx + r, cy - k, cx + r, cy, 3.]
    };
    let same = [1., 0., 0., 1., 0., 0.];
    let fill = |d: Vec<f32>, ink: Ink| Op::Fill { d: d.into(), ink, alpha: None };
    let stops = |a: &str, b: &str| -> jot_blocks::canvas::Stops { [(0., a.into()), (0.5, "#e87ba4".into()), (1., b.into())].into() };
    let turn = |angle: f32| {
        let (s, c) = angle.sin_cos();
        [c, s, -s, c, cx, cy]
    };
    let hand = (frame.t as f32 * std::f32::consts::TAU / 60.).sin_cos();
    let (dx, dy) = (hand.0 * r * 0.8, -hand.1 * r * 0.8);
    let mut ops = vec![
        fill(vec![0., 0., 0., 1., frame.w, 0., 1., frame.w, frame.h, 1., 0., frame.h, 3.], Ink::Linear { linear: [0., 0., frame.w, 0.], stops: stops("#1e5ac833", "#d42a1f33"), m: same }),
        fill(round(r), Ink::Radial { radial: [cx, cy, r, cx - r * 0.3, cy - r * 0.3, 0.], stops: stops("#ffffff", "#2a78d6"), m: same }),
        Op::Fill { d: round(r * 0.4).into(), ink: Ink::Conic { conic: [cx, cy, 0.], stops: stops("#eda100", "#1baf7a"), m: same }, alpha: Some(0.6) },
        fill(vec![0., cx - 2., cy, 1., cx + dx, cy + dy, 1., cx + 2., cy, 3.], Ink::Flat("#0a0a0a".into())),
    ];
    ops.extend((1..=12).map(|hour| {
        let angle = hour as f32 * std::f32::consts::TAU / 12.;
        let mut m = turn(angle);
        (m[4], m[5]) = (cx + angle.sin() * r * 0.85, cy - angle.cos() * r * 0.85);
        Op::Text { t: hour.to_string().into(), size: 12., weight: 600, family: Family::Sans, align: TextAlign::Center, base: Base::Middle, width: None, m, ink: Ink::Flat("#0a0a0a".into()), alpha: None }
    }));
    Drawing { ops, again: Some(0.) }
}
