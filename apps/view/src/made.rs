//! A widget from its Jot, for the tests: compiled as the core compiles it, drawn, used, its calls answered.
//! Its clock stands still at `NOW` until a test moves it (`wait`).

use std::fmt::Write;
use std::rc::Rc;

use serde_json::{Value, json};

use crate::env::{Env, Form};
use crate::event::{Effect, Event};
use crate::ui::Ui;
use crate::view::*;

/// 2026-12-19 02:00 UTC, a Saturday.
pub(crate) const NOW: f64 = 1_797_645_600_000.;

pub(crate) struct Made {
    pub ui: Ui,
    /// Everything it asked its client for, in order.
    pub asked: Vec<Effect>,
}

/// What the core sends of a widget: its Jot compiled, the data over its defaults.
pub(crate) fn messages(source: &str, data: &Value) -> Value {
    let given = jot::json::parse(&data.to_string()).ok();
    let made = jot::compile(source, &jot::Options { data: given.as_ref().and_then(|d| d.as_obj()).cloned(), final_: true });
    let report: Value = serde_json::from_str(&made.report.to_json()).unwrap();
    let wrong: Vec<&Value> = report["diagnostics"].as_array().into_iter().flatten().filter(|d| d["level"] == "warn").collect();
    assert!(wrong.is_empty(), "the Jot is wrong: {wrong:?}\n{source}");
    let mut sent: Value = serde_json::from_str(&jot::to_a2ui(&made.ir, None).to_json()).unwrap();
    let surface = sent.as_array_mut().into_iter().flatten().find_map(|m| m.get_mut("createSurface")).unwrap();
    for (k, v) in data.as_object().into_iter().flatten() {
        surface["dataModel"][k] = v.clone();
    }
    sent
}

impl Made {
    pub fn of(source: &str) -> Made {
        Made::with(source, json!({}))
    }

    pub fn with(source: &str, data: Value) -> Made {
        Made::on(Env::default(), source, data)
    }

    pub fn phone(source: &str, data: Value) -> Made {
        Made::on(Env { form: Form::Phone, ..Env::default() }, source, data)
    }

    pub fn on(env: Env, source: &str, data: Value) -> Made {
        let mut ui = Ui::at(Env { me: "me".into(), zone: "UTC".into(), ..env }, NOW);
        let asked = ui.load(&messages(source, &data));
        Made { ui, asked }
    }

    /// As a client has it: its clock is this machine's.
    pub fn live(source: &str) -> Made {
        let mut ui = Ui::new(Env { me: "me".into(), zone: "UTC".into(), ..Env::default() });
        let asked = ui.load(&messages(source, &json!({})));
        ui.view();
        Made { ui, asked }
    }

    pub fn view(&mut self) -> Rc<View> {
        self.ui.view()
    }

    /// The part with an id.
    pub fn at(&mut self, id: &str) -> View {
        let v = self.view();
        find(&v, &|v| v.id == id).unwrap_or_else(|| panic!("nothing is #{id}\n{}", outline(&v))).clone()
    }

    pub fn there(&mut self, id: &str) -> bool {
        find(&self.view(), &|v| v.id == id).is_some()
    }

    /// The first part that says just these words itself.
    pub fn saying(&mut self, words: &str) -> View {
        let v = self.view();
        find(&v, &|v| says(v) == words).unwrap_or_else(|| panic!("nothing says “{words}”\n{}", outline(&v))).clone()
    }

    /// Every word it shows, a part a line.
    pub fn words(&mut self) -> String {
        let mut out = vec![];
        each(&self.view(), &mut |v| {
            let w = says(v);
            if !w.is_empty() {
                out.push(w);
            }
        });
        out.join("\n")
    }

    /// Sends what happened to a part, and answers what it asked for because of it.
    pub fn send(&mut self, id: &str, e: Event) -> Vec<Effect> {
        let asked = self.ui.event(id, e);
        self.asked.extend(asked.clone());
        asked
    }

    pub fn press(&mut self, id: &str) -> Vec<Effect> {
        self.send(id, Event::Press { mods: vec![] })
    }

    pub fn change(&mut self, id: &str, value: Value) -> Vec<Effect> {
        self.send(id, Event::Change { value })
    }

    pub fn commit(&mut self, id: &str, value: Value) -> Vec<Effect> {
        self.send(id, Event::Commit { value })
    }

    pub fn key(&mut self, id: &str, key: &str) -> Vec<Effect> {
        self.send(id, Event::Key { key: key.into() })
    }

    pub fn choose(&mut self, id: &str, item: &str) -> Vec<Effect> {
        self.send(id, Event::Choose { id: item.into() })
    }

    /// Lets time go by, ms.
    pub fn wait(&mut self, ms: f64) -> Vec<Effect> {
        let to = self.ui.now + ms;
        let mut out = vec![];
        while let Some(at) = self.ui.wake().filter(|at| *at <= to) {
            out.extend(self.ui.tick(at.max(self.ui.now)));
            if at <= self.ui.now && self.ui.wake().is_some_and(|next| next <= at) {
                break;
            }
        }
        out.extend(self.ui.tick(to));
        self.asked.extend(out.clone());
        out
    }

    /// Answers the last call it made: what the tool said, or what went wrong.
    pub fn answer(&mut self, got: Result<Value, &str>) -> Vec<Effect> {
        let call = self.asked.iter().rev().find_map(|e| match e {
            Effect::Act { call, .. } | Effect::Plot { call, .. } => Some(call.clone()),
            _ => None,
        });
        let asked = self.ui.settled(&call.expect("it made no call"), got.map_err(str::to_string));
        self.asked.extend(asked.clone());
        asked
    }

    /// The calls it made: each action's name and its args.
    pub fn calls(&self) -> Vec<(String, Value)> {
        self.asked.iter().filter_map(|e| match e { Effect::Act { action, args, .. } | Effect::Ask { action, args, .. } => Some((action.clone(), args.clone())), _ => None }).collect()
    }

    /// What was wrong in it, in the words its writer gets.
    pub fn faults(&self) -> Vec<String> {
        self.asked.iter().filter_map(|e| match e { Effect::Fault { message, .. } => Some(message.clone()), _ => None }).collect()
    }

    /// What a `#id` holds.
    pub fn get(&self, id: &str) -> Value {
        self.ui.store.get(id).clone()
    }

    /// The tree, a line a part, to read while writing a test.
    pub fn outline(&mut self) -> String {
        outline(&self.view())
    }
}

/// What a part says itself, not in its kids.
pub(crate) fn says(v: &View) -> String {
    match &v.part {
        Part::Text(t) => t.runs.iter().map(|r| r.t.as_str()).collect(),
        Part::Pair { label, value, .. } => format!("{label}: {value}"),
        Part::Row(r) => r.label.clone(),
        Part::Tick { label, .. } | Part::Meter { label, .. } | Part::Slider { label, .. } => label.clone(),
        _ => String::new(),
    }
}

pub(crate) fn find<'v>(v: &'v View, is: &impl Fn(&View) -> bool) -> Option<&'v View> {
    if is(v) { Some(v) } else { v.kids.iter().find_map(|k| find(k, is)) }
}

pub(crate) fn each<'v>(v: &'v View, f: &mut impl FnMut(&'v View)) {
    f(v);
    v.kids.iter().for_each(|k| each(k, f));
}

fn outline(v: &View) -> String {
    fn line(v: &View, deep: usize, out: &mut String) {
        let mut own = serde_json::to_value(v).unwrap();
        let o = own.as_object_mut().unwrap();
        let (part, id, kids) = (o.remove("part").unwrap_or_default(), o.remove("id").unwrap_or_default(), o.remove("kids"));
        drop(kids);
        o.remove("path");
        let rest = o.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join(" ");
        let _ = writeln!(out, "{}{} #{} {rest}", "  ".repeat(deep), part.as_str().unwrap_or_default(), id.as_str().unwrap_or_default());
        v.kids.iter().for_each(|k| line(k, deep + 1, out));
    }
    let mut out = String::new();
    line(v, 0, &mut out);
    out
}

#[test]
fn a_widget_is_drawn_from_its_jot() {
    let mut m = Made::with("col\n  title \"{@who}'s week\"\n  text \"{@n} things\"\n", json!({ "who": "Ada", "n": 1200 }));
    assert_eq!(m.words(), "Ada's week\n1,200 things");
    assert!(m.faults().is_empty() && !m.ui.empty());
}
