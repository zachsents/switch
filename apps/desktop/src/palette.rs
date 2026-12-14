//! ⌘K (the desktop's `ui/palette.tsx` and `palette-choices.tsx`), as old Switchboard's search did:
//! spaces (archived ones too, once looked for), what was said or kept that holds the words (the
//! brain's find), every command by its name with its keys, and a new space by that name, matched
//! loosely (nucleo's fuzzy matcher, best first). ↑ ↓ move, Enter chooses, Tab on a space opens the
//! composer aimed at it, Esc closes. A new space is shown at once; if the brain says no, the
//! palette stays open with its reason.

use std::time::Duration;

use gpui::{
    AnyElement, App, AppContext, Context, ElementId, Entity, FocusHandle, Focusable, FontWeight, InteractiveElement, IntoElement,
    KeyDownEvent, MouseButton, ParentElement, Render, SharedString, StatefulInteractiveElement, Styled, Task, Window,
    div, prelude::*, px,
};
use serde_json::{Value, json};
use ui_sdk::components::input::{Input, InputOptions};
use ui_sdk::kernel::ChangeOptions;

use crate::brain::{Brain, HOME};
use crate::derive::{Derived, above};
use crate::json::{gs, gu, list};
use switch_ui::kit::{self, fold};
use switch_ui::look::{Look, u};
use switch_ui::marks;
use crate::model::model;
use crate::nav::{Nav, Page};
use crate::net::Net;
use crate::shell::Shell;
use crate::spaces::{new_space_id, warmest};

/// What the brain found that holds the words: a line, an item or a memory.
#[derive(Clone, Debug)]
pub struct Found {
    pub kind: String,
    pub id: String,
    pub space: String,
    pub seq: u64,
    pub line: String,
}

fn found_of(v: &Value) -> Vec<Found> {
    list(v)
        .iter()
        .filter(|f| matches!(gs(f, "kind").as_str(), "message" | "item" | "memory") && !gs(f, "space").is_empty())
        .map(|f| Found { kind: gs(f, "kind"), id: gs(f, "id"), space: gs(f, "space"), seq: gu(f, "seq"), line: gs(f, "line") })
        .collect()
}

#[derive(Clone)]
enum Icon {
    Ring(String),
    Hand,
    New,
    None,
}

#[derive(Clone)]
enum Go {
    Space(String, Option<u64>),
    Memory,
    /// A new space: its id, name and parent.
    Make(String, String, Option<String>),
    /// A command, run as its keys would.
    Run(crate::commands::Command),
}

#[derive(Clone)]
struct Choice {
    key: String,
    label: String,
    /// Matched too, but not shown: where it is.
    also: String,
    icon: Icon,
    go: Go,
    /// Found by the brain in what was said or kept: shown whatever the words.
    found: bool,
    /// A command's keys, at the row's end.
    keys: String,
}

/// Every command the palette runs, by its name, with its keys.
fn commands() -> Vec<Choice> {
    use crate::commands::{Act, Command, shortcuts, shown_keys};
    shortcuts()
        .into_iter()
        .filter_map(|s| match &s.act {
            Act::Do(c) if *c != Command::Find => {
                let section = matches!(c, Command::Settings(k) if k != "general");
                let label = if section { format!("{} Settings", s.label) } else { s.label.to_string() };
                Some(Choice { key: format!("c:{label}"), label, also: s.group.to_string(), icon: Icon::None, go: Go::Run(c.clone()), found: false, keys: shown_keys(&s) })
            }
            _ => None,
        })
        .collect()
}

/// How well the words match: nucleo's score, none when they don't.
fn score(pattern: &nucleo_matcher::pattern::Pattern, text: &str, m: &mut nucleo_matcher::Matcher) -> Option<u32> {
    let mut buf = vec![];
    pattern.score(nucleo_matcher::Utf32Str::new(text, &mut buf), m)
}

fn groups(b: &Brain, here: &str, query: &str, hits: &[Found], made: &str, making: bool) -> Vec<(&'static str, Vec<Choice>)> {
    let words = query.trim();
    let space = |id: &str, name: &str| Choice {
        key: format!("s:{id}"),
        label: if id == HOME { "Home".into() } else { name.to_string() },
        also: above(b, id).iter().filter(|y| *y != HOME).filter_map(|y| b.spaces.get(y).map(|s| s.name.clone())).collect::<Vec<_>>().join(" "),
        icon: Icon::Ring(id.to_string()),
        go: Go::Space(id.to_string(), None),
        found: false,
        keys: String::new(),
    };
    let mut spaces: Vec<Choice> = warmest(b).into_iter().map(|x| space(&x.id, &x.name)).collect();
    if !words.is_empty() {
        spaces.extend(b.spaces.values().filter(|x| x.archived).map(|x| space(&x.id, &x.name)));
    }
    // A line goes to its place in the chat, an item to its space, a memory to Memory.
    let found: Vec<Choice> = hits
        .iter()
        .filter(|h| b.spaces.contains_key(&h.space))
        .map(|h| Choice {
            key: format!("f:{}:{}", h.kind, h.id),
            label: h.line.clone(),
            also: b.spaces.get(&h.space).map(|s| s.name.clone()).unwrap_or_default(),
            icon: if h.kind == "item" { Icon::Hand } else { Icon::Ring(h.space.clone()) },
            go: if h.kind == "memory" { Go::Memory } else { Go::Space(h.space.clone(), (h.kind == "message").then_some(h.seq)) },
            found: true,
            keys: String::new(),
        })
        .collect();
    let make: Vec<Choice> = if words.is_empty() && !making {
        vec![]
    } else {
        vec![Choice {
            key: "c:new".into(),
            label: if words.is_empty() { "New space".into() } else { format!("New space “{words}”") },
            also: words.to_string(),
            icon: Icon::New,
            go: Go::Make(made.to_string(), words.to_string(), (here != HOME).then(|| here.to_string())),
            found: true,
            keys: String::new(),
        }]
    };
    if making {
        return vec![("New", make)];
    }
    let q = fold(words);
    let pattern = nucleo_matcher::pattern::Pattern::new(&q, nucleo_matcher::pattern::CaseMatching::Ignore, nucleo_matcher::pattern::Normalization::Smart, nucleo_matcher::pattern::AtomKind::Fuzzy);
    let mut m = nucleo_matcher::Matcher::new(nucleo_matcher::Config::DEFAULT);
    // How well each matches: by its name, else by where it is too; what was found shows whatever
    // the words.
    let mut rate = |items: Vec<Choice>| -> Vec<(u32, Choice)> {
        items
            .into_iter()
            .filter_map(|c| {
                if q.is_empty() || c.found {
                    return Some((0, c));
                }
                let by_name = score(&pattern, &fold(&c.label), &mut m);
                let by_all = score(&pattern, &fold(&format!("{} {}", c.label, c.also)), &mut m);
                by_name.or(by_all.map(|s| s / 2)).map(|s| (s, c))
            })
            .collect()
    };
    let rated = [("Spaces", rate(spaces)), ("Commands", rate(commands())), ("Found", rate(found)), ("New", rate(make))];
    // Loose matches (letters strewn through a name) go when a close one is there: a match keeps
    // its place within half the best's score. Each group best first, the group with the best first.
    let best = rated.iter().flat_map(|(_, r)| r.iter().map(|(s, _)| *s)).max().unwrap_or(0);
    let mut out: Vec<(u32, &'static str, Vec<Choice>)> = rated
        .into_iter()
        .map(|(g, mut r)| {
            r.retain(|(s, c)| c.found || s * 2 >= best);
            r.sort_by_key(|(s, _)| std::cmp::Reverse(*s));
            let top = r.iter().filter(|(_, c)| !c.found).map(|(s, _)| *s).max().unwrap_or(0);
            (top, g, r.into_iter().map(|(_, c)| c).collect::<Vec<_>>())
        })
        .filter(|(_, _, items)| !items.is_empty())
        .collect();
    if !q.is_empty() {
        out.sort_by_key(|(s, _, _)| std::cmp::Reverse(*s));
    }
    out.into_iter().map(|(_, g, items)| (g, items)).collect()
}

pub struct Palette {
    /// What had focus before it opened: it gets it back as it closes.
    restore: Option<FocusHandle>,
    /// Its list, kept scrolled to the highlight as the keys move it.
    scroll: gpui::ScrollHandle,
    reveal: bool,
    /// What the brain found for each of the words asked, and when.
    found: std::collections::HashMap<String, (std::time::Instant, Vec<Found>)>,
    input: Entity<Input>,
    /// The words the brain was last asked about, and what it found.
    settled: String,
    hits: Vec<Found>,
    asking: Task<()>,
    highlight: usize,
    error: Option<String>,
    /// The id a new space by these words takes.
    made: String,
    creating: Option<String>,
    focus: FocusHandle,
    was_open: bool,
}

impl Palette {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let weak = cx.entity().downgrade();
        let input = cx.new(|cx| {
            Input::new(
                InputOptions::default()
                    .placeholder("Find…")
                    .field_style(kit::field_style())
                    .on_value_change(move |_, _, _, cx| {
                        weak.update(cx, |this, cx| this.typed(cx)).ok();
                    }),
                window,
                cx,
            )
        });
        // However it closes (Esc, a choice, ⌘K, a click outside), its words, finds and reason go as it
        // does, and focus goes back.
        cx.observe_in(&Shell::entity(cx), window, |this: &mut Palette, shell, window, cx| {
            if !shell.read(cx).finding && this.was_open {
                this.shut(window, cx);
            }
            cx.notify();
        })
        .detach();
        cx.observe(&model(cx), |this: &mut Palette, _, cx| {
            if this.was_open {
                cx.notify();
            }
        })
        .detach();
        Palette { restore: None, scroll: gpui::ScrollHandle::new(), reveal: false, found: Default::default(), input, settled: String::new(), hits: vec![], asking: Task::ready(()), highlight: 0, error: None, made: new_space_id(""), creating: None, focus: cx.focus_handle(), was_open: false }
    }

    fn query(&self, cx: &App) -> String {
        self.input.read(cx).get_value().to_string()
    }

    // A final keystroke and Enter can precede the input's change callback. Until
    // it runs, neither the highlighted row nor a new space's id is current.
    fn current(&self, cx: &App) -> bool {
        let input = self.input.read(cx);
        input.field().read(cx).value() == input.get_value()
    }

    /// The words changed: the highlight goes back to the first, and the brain is asked a moment
    /// after the last key.
    fn typed(&mut self, cx: &mut Context<Self>) {
        let q = self.query(cx).trim().to_string();
        self.highlight = 0;
        self.made = new_space_id(&q);
        // Drop old hits immediately. Returning to the previous query must also cancel the
        // intervening debounce, even if the previous results are still cached.
        self.hits.clear();
        self.settled.clear();
        self.error = None;
        if q.is_empty() {
            self.asking = Task::ready(());
            cx.notify();
            return;
        }
        self.asking = cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(150)).await;
            // The words settled: what was found for the last ones goes; what was found for these
            // in the last 15 s shows until the brain answers again.
            let Ok(answer) = this.update(cx, |this, cx| {
                this.settled = q.clone();
                this.hits = this.found.get(&q).filter(|(at, _)| at.elapsed() < Duration::from_secs(15)).map(|(_, h)| h.clone()).unwrap_or_default();
                cx.notify();
                cx.global::<Net>().page("find", json!({ "query": q }))
            }) else {
                return;
            };
            let got = answer.await;
            this.update(cx, |this, cx| {
                if let Ok(Ok(v)) = got {
                    let hits = found_of(&v);
                    this.found.insert(q.clone(), (std::time::Instant::now(), hits.clone()));
                    if this.settled == q && this.query(cx).trim() == q {
                        this.hits = hits;
                    }
                }
                cx.notify();
            })
            .ok();
        });
        cx.notify();
    }

    fn shut(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.was_open = false;
        self.creating = None;
        self.error = None;
        self.settled.clear();
        self.hits.clear();
        self.asking = Task::ready(());
        let input = self.input.clone();
        window.defer(cx, move |window, cx| {
            input.update(cx, |i, cx| {
                i.clear(ChangeOptions::default(), window, cx);
            });
        });
        if let Some(h) = self.restore.take() {
            window.focus(&h, cx);
        }
    }

    /// Closes it: however it closes (Esc, a choice, ⌘K, a click outside), its words and reason are
    /// cleared as it goes (`body`).
    fn close(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        Shell::update(cx, |s| {
            s.finding = false;
            s.making = false;
        });
    }

    fn choices(&self, cx: &App) -> Vec<(&'static str, Vec<Choice>)> {
        let here = crate::commands::here(cx);
        let making = Shell::entity(cx).read(cx).making;
        groups(&model(cx).read(cx).brain, &here, &self.query(cx), if self.query(cx).trim().is_empty() || making { &[] } else { &self.hits }, &self.made, making)
    }

    fn quote(&mut self, c: &Choice, window: &mut Window, cx: &mut Context<Self>) {
        if self.creating.is_some() || !self.current(cx) || self.query(cx).trim() != self.settled { return; }
        let Go::Space(source, Some(seq)) = &c.go else { return };
        let here = crate::commands::here(cx);
        let anchor = crate::brain::Anchor { at: Some(0), source_space: Some(source.clone()), ..Default::default() };
        let quote = crate::brain::Reply::Message { seq: *seq, text: c.label.clone(), anchor, reply: None };
        self.close(window, cx);
        let thread = Shell::entity(cx).read(cx).discussion.as_ref()
            .filter(|(space, _)| space == &here)
            .and_then(|(_, root)| root.source()).map(|seq| format!("post:{here}:{seq}"));
        crate::replying::attach(thread.as_deref().unwrap_or(&here), quote, cx);
    }

    fn choose(&mut self, c: Choice, window: &mut Window, cx: &mut Context<Self>) {
        if self.creating.is_some() || !self.current(cx) { return; }
        match c.go {
            Go::Space(id, at) => {
                Nav::open_at(id, at, cx);
                self.close(window, cx);
            }
            Go::Memory => {
                crate::settings::open("memory", cx);
                self.close(window, cx);
            }
            Go::Run(c) => {
                // As its keys would, from where the keyboard was before the palette opened.
                self.close(window, cx);
                window.defer(cx, move |window, cx| window.dispatch_action(Box::new(crate::commands::Do(c)), cx));
            }
            Go::Make(_, name, _) if name.is_empty() => {}
            Go::Make(id, name, parent) => {
                self.creating = Some(id.clone());
                let created = id.clone();
                let refused = id.clone();
                self.error = None;
                let this = cx.entity().downgrade();
                let this2 = this.clone();
                crate::spaces::create(
                    &id,
                    &name,
                    parent.as_deref(),
                    Box::new(move |cx| {
                        if let Some(p) = this.upgrade() {
                            p.update(cx, |p, cx| {
                                if p.creating.as_ref() != Some(&created) { return; }
                                p.creating = None;
                                Nav::open(Page::Space(created), cx);
                                p.error = None;
                                Shell::update(cx, |s| {
                                    s.finding = false;
                                    s.making = false;
                                });
                                cx.notify();
                            });
                        }
                    }),
                    Box::new(move |reason, cx| {
                        if let Some(p) = this2.upgrade() {
                            p.update(cx, |p, cx| {
                                if p.creating.as_ref() != Some(&refused) { return; }
                                p.creating = None;
                                p.error = Some(if reason.is_empty() { "Didn't go through".into() } else { reason });
                                cx.notify();
                            });
                        }
                    }),
                    cx,
                );
            }
        }
    }

    fn on_key(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let key = e.keystroke.key.as_str();
        if (self.creating.is_some() && key != "escape") || (matches!(key, "enter" | "tab" | "down" | "up") && !self.current(cx)) {
            cx.stop_propagation();
            return;
        }
        let flat: Vec<Choice> = self.choices(cx).into_iter().flat_map(|(_, c)| c).collect();
        match e.keystroke.key.as_str() {
            // Tab on a space: the composer, aimed there, over wherever the window is.
            "tab" => {
                cx.stop_propagation();
                if let Some(Choice { go: Go::Space(id, None), .. }) = flat.get(self.highlight.min(flat.len().saturating_sub(1))).filter(|c| c.key.starts_with("s:")).cloned() {
                    self.close(window, cx);
                    cx.defer(move |cx| crate::composer::toggle(Some(id), cx));
                }
            }
            "down" if !flat.is_empty() => {
                self.reveal = true;
                self.highlight = (self.highlight + 1) % flat.len();
                cx.stop_propagation();
                cx.notify();
            }
            "up" if !flat.is_empty() => {
                self.reveal = true;
                self.highlight = (self.highlight + flat.len() - 1) % flat.len();
                cx.stop_propagation();
                cx.notify();
            }
            "enter" => {
                cx.stop_propagation();
                if let Some(c) = flat.get(self.highlight.min(flat.len().saturating_sub(1))).cloned() {
                    if e.keystroke.modifiers.shift && matches!(&c.go, Go::Space(_, Some(_))) {
                        self.quote(&c, window, cx);
                    } else {
                        self.choose(c, window, cx);
                    }
                }
            }
            "escape" => {
                cx.stop_propagation();
                self.close(window, cx);
            }
            _ => {}
        }
    }
}

impl Focusable for Palette {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

fn icon(i: &Icon, b: &Derived, l: &Look) -> AnyElement {
    match i {
        Icon::Ring(id) => {
            let st = b.station(id);
            marks::ring(&st.code, l.ink_of(&st), l.z(18.), l.bg, l.ink, id == HOME).into_any_element()
        }
        Icon::Hand => marks::hand(l.z(14.), l).into_any_element(),
        Icon::New => div().size(l.z(18.)).rounded_full().border(l.z(2.3)).border_dashed().border_color(l.ink3).into_any_element(),
        Icon::None => div().into_any_element(),
    }
}

impl Palette {
    fn body(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let open = Shell::entity(cx).read(cx).finding;
        if !open {
            if self.was_open {
                self.shut(window, cx);
            }
            return div().into_any_element();
        }
        if !self.was_open {
            self.was_open = true;
            self.highlight = 0;
            self.made = new_space_id("");
            self.restore = window.focused(cx);
            let h = self.input.read(cx).focus_handle(cx);
            window.focus(&h, cx);
        }
        let l = Look::get(cx);
        let groups = self.choices(cx);
        let total: usize = groups.iter().map(|(_, c)| c.len()).sum();
        let lit = self.highlight.min(total.saturating_sub(1));
        let derived = &model(cx).read(cx).derived;
        let mut rows: Vec<AnyElement> = vec![];
        let mut i = 0;
        let mut lit_row = 0;
        for (g, items) in &groups {
            rows.push(kit::small(div()).flex().h(u(24.)).items_center().px(u(12.)).font_weight(FontWeight::SEMIBOLD).text_color(l.ink2).child(*g).into_any_element());
            for c in items {
                let n = i;
                if n == lit {
                    lit_row = rows.len();
                }
                let chosen = c.clone();
                let quoted = c.clone();
                rows.push(
                    div()
                        .id(ElementId::Name(c.key.clone().into()))
                        .flex()
                        .h(u(24.))
                        .items_center()
                        .gap(u(8.))
                        .px(u(12.))
                        .text_size(u(13.))
                        .line_height(u(16.))
                        .when(n == lit, |d| d.bg(l.hover))
                        .on_mouse_move(cx.listener(move |this, _, _, cx| {
                            if this.highlight != n {
                                this.highlight = n;
                                cx.notify();
                            }
                        }))
                        .on_click(cx.listener(move |this, _, window, cx| this.choose(chosen.clone(), window, cx)))
                        .child(div().flex().w(u(18.)).flex_none().justify_center().child(icon(&c.icon, derived, &l)))
                        .child(div().flex_1().min_w_0().truncate().child(SharedString::from(c.label.clone())))
                        .when(matches!(&c.go, Go::Space(_, Some(_))), |d| d.child(
                            kit::button(SharedString::from(format!("quote-{}", c.key)), kit::Btn::Flat, self.creating.is_none(), &l)
                                .aria_label("Quote")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    cx.stop_propagation();
                                    this.quote(&quoted, window, cx);
                                }))
                                .child("Quote")
                        ))
                        .when(!c.keys.is_empty(), |d| d.child(div().flex_none().text_color(l.ink2).child(SharedString::from(c.keys.clone()))))
                        .into_any_element(),
                );
                i += 1;
            }
        }
        let vh = window.viewport_size().height;
        if std::mem::take(&mut self.reveal) {
            self.scroll.scroll_to_item(lit_row);
        }
        div()
            .id("palette-backdrop")
            .absolute()
            .top_0()
            .left_0()
            .size_full()
            .occlude()
            // The backdrop covers every page: a press on one is the backdrop's.
            .child(crate::webview::covering())
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.close(window, cx)))
            .child(
                kit::sheet(560., window, &l)
                    .id("palette")
                    .key_context("Palette")
                    .occlude()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .capture_key_down(cx.listener(|this, e: &KeyDownEvent, window, cx| this.on_key(e, window, cx)))
                    .child(div().flex().h(u(44.)).items_center().px(u(12.)).border_b(px(l.w1)).border_color(l.line1).text_size(u(14.)).line_height(u(20.)).child(Input::root(&self.input, cx).text_color(l.ink).aria_label("Find").w_full()))
                    .when_some(self.error.clone(), |d, e| {
                        d.child(kit::small(div()).flex().h(u(24.)).items_center().px(u(12.)).text_color(l.red).border_b(px(l.w2)).border_color(l.line2).child(e))
                    })
                    .when(total == 0, |d| d.child(kit::ui(div()).flex().h(u(24.)).items_center().px(u(12.)).text_color(l.ink2).child("Nothing")))
                    .when(total > 0, |d| d.child(div().id("palette-list").max_h(l.z(420.).min(vh * 0.6)).overflow_y_scroll().track_scroll(&self.scroll).children(rows))),
            )
            .into_any_element()
    }
}

impl Render for Palette {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        crate::boundary::guard("palette", window, cx, |window, cx| self.body(window, cx).into_any_element())
    }
}
