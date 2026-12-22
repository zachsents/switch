//! One of a list, in each component that draws its own lines: an `item` (a tab, a step, an event) under `@rows` is there
//! once a row, its words, its `when:`, its action and what it holds all reading that row.

use serde_json::{Value, json};

use crate::event::{Effect, Event};
use crate::made::{Made, each, find, says};
use crate::view::*;

fn rooms() -> Value {
    json!({ "rooms": [
        { "id": 4, "called": "Attic", "way": "Up", "cost": 1200.5, "open": true },
        { "id": 9, "called": "Cellar", "way": "Down", "cost": 80, "open": false },
    ] })
}

fn made(source: &str) -> Made {
    Made::with(source, rooms())
}

/// What was called: with which args, and which value it heard.
fn heard(m: &Made) -> Vec<(String, Value, Value)> {
    m.asked.iter().filter_map(|e| match e { Effect::Act { action, args, value, .. } | Effect::Ask { action, args, value, .. } => Some((action.clone(), args.clone(), value.clone())), _ => None }).collect()
}

/// The smallest part that takes a press and says these words.
fn key(m: &mut Made, words: &str) -> String {
    let (v, mut got) = (m.view(), None);
    each(&v, &mut |k| {
        if (k.on.press || matches!(k.part, Part::Key { .. })) && find(k, &|v| says(v) == words).is_some() {
            got = Some(k.id.clone());
        }
    });
    got.unwrap_or_else(|| panic!("nothing to press says “{words}”\n{}", m.outline()))
}

fn press(m: &mut Made, words: &str) {
    let id = key(m, words);
    m.press(&id);
}

/// What a native picker offers, each choice with what's said of it.
fn offered(m: &mut Made, id: &str) -> Vec<(String, String, bool)> {
    match m.at(id).part {
        Part::Select { options, .. } | Part::Segmented { options, .. } => options.into_iter().map(|o| (o.label, o.sub, o.off)).collect(),
        p => panic!("no picker: {p:?}"),
    }
}

#[test]
fn a_pickers_choices_are_its_rows() {
    for kind in ["select", "segmented", "combobox"] {
        let mut m = made(&format!("{kind} #at @rooms\n  item \"{{^called}}\" \"{{^way}}\" value:^id args:id !seen\n"));
        assert_eq!(offered(&mut m, "n1"), [("Attic".into(), "Up".into(), false), ("Cellar".into(), "Down".into(), false)], "{kind}");
        m.change("n1", json!("9"));
        assert_eq!((m.get("at"), heard(&m)), (json!(9), vec![("seen".into(), json!({ "id": 9 }), json!(9))]), "{kind}");
    }
}

#[test]
fn choices_on_lines_are_rows_too() {
    for (kind, value) in [("radio", json!(9)), ("checks", json!([9])), ("toggles", json!(9)), ("listbox", json!(9)), ("listbox multiple", json!([9]))] {
        let mut m = made(&format!("{kind} #at @rooms\n  item \"{{^called}}\" \"{{^way}}\" value:^id args:id !seen\n"));
        press(&mut m, "Cellar");
        assert_eq!((m.get("at"), heard(&m)), (value, vec![("seen".into(), json!({ "id": 9 }), json!(9))]), "{kind}");
        if !kind.starts_with("toggles") {
            assert!(m.words().contains("Down"), "{kind}: what's said of it\n{}", m.words());
        }
    }
}

#[test]
fn a_control_and_its_choice_both_act() {
    let mut m = made("radio #at @rooms !moved\n  item ^called value:^id args:id !seen\n");
    press(&mut m, "Cellar");
    assert_eq!(heard(&m).iter().map(|h| (h.0.as_str(), h.2.clone())).collect::<Vec<_>>(), [("seen", json!(9)), ("moved", json!(9))]);
    // One that asks first is only picked once it may be.
    let mut m = made("radio #at @rooms\n  item ^called value:^id args:id ?enter\n");
    let before = m.get("at");
    press(&mut m, "Cellar");
    assert_eq!(m.get("at"), before);
    let call = m.asked.iter().find_map(|e| match e { Effect::Ask { call, .. } => Some(call.clone()), _ => None }).unwrap();
    m.ui.answered(&call, true, "");
    assert_eq!(m.get("at"), json!(9));
}

#[test]
fn written_choices_act_as_rows_do() {
    let mut m = Made::of("radio #at !moved\n  item \"Attic\"\n  item \"Cellar\" !seen\n");
    press(&mut m, "Cellar");
    press(&mut m, "Attic");
    assert_eq!(heard(&m).iter().map(|h| (h.0.as_str(), h.2.clone())).collect::<Vec<_>>(), [("seen", json!("Cellar")), ("moved", json!("Cellar"))], "the first call is still out when the second's asked for");
}

#[test]
fn only_the_rows_it_is_for() {
    let mut m = made("select #at @rooms\n  item \"{^called}\" when:^open\n");
    assert_eq!(offered(&mut m, "n1").len(), 1);
    // More than one says more than one kind of row.
    let mut m = made("select #at @rooms\n  item \"{^called}, open\" when:^open\n  item \"{^called}\" unless:^open\n");
    assert_eq!(offered(&mut m, "n1").iter().map(|o| o.0.as_str()).collect::<Vec<_>>(), ["Attic, open", "Cellar"]);
    let mut m = made("tabs #at @rooms\n  tab \"{^called}\" when:^open\n    text ^way\n");
    assert_eq!(offered(&mut m, "n1").len(), 1);
}

#[test]
fn a_tab_a_row() {
    for tab in ["tab ^called", "tab \"{^called}\"", "tab ^called #same"] {
        let mut m = made(&format!("tabs #at @rooms\n  {tab} badge:^id args:id !seen\n    text ^way\n    button \"Go\" args:id !go\n"));
        assert_eq!(offered(&mut m, "n1"), [("Attic".into(), "4".into(), false), ("Cellar".into(), "9".into(), false)], "{tab}");
        assert!(m.words().contains("Up") && !m.words().contains("Down"), "{tab}");
        m.change("n1", json!("Cellar"));
        assert!(m.words().contains("Down") && !m.words().contains("Up"), "{tab}\n{}", m.outline());
        press(&mut m, "Go");
        assert_eq!(heard(&m).iter().map(|h| (h.0.as_str(), h.1.clone())).collect::<Vec<_>>(), [("seen", json!({ "id": 9 })), ("go", json!({ "id": 9 }))], "{tab}");
    }
}

#[test]
fn a_step_a_row() {
    let mut m = made("stepper #at @rooms\n  step ^called ^way args:id !seen\n    text \"In the {^called}\"\n");
    assert!(m.words().contains("In the Attic") && m.words().contains("Up"), "{}", m.outline());
    m.press("n1.next");
    assert_eq!((m.get("at"), heard(&m)), (json!("Cellar"), vec![("seen".into(), json!({ "id": 9 }), json!("Cellar"))]));
    assert!(m.words().contains("In the Cellar"));
}

#[test]
fn an_event_a_row() {
    for event in ["event ^called ^way", "event \"{^called}\" \"{^way}\""] {
        let mut m = made(&format!("timeline @rooms !looked\n  {event} time:^id args:id !seen\n    caption \"{{^cost}}\" fmt:usd\n"));
        assert_eq!(m.words(), "Attic\n4\nUp\n$1,200.50\nCellar\n9\nDown\n$80", "{event}");
        press(&mut m, "Cellar");
        assert_eq!(heard(&m).iter().map(|h| (h.0.as_str(), h.1.clone())).collect::<Vec<_>>(), [("seen", json!({ "id": 9 })), ("looked", json!({}))], "{event}");
    }
}

#[test]
fn a_line_that_opens_a_row() {
    for item in ["item ^called", "item \"{^called}\" \"{^way}\""] {
        let mut m = made(&format!("accordion #at @rooms\n  {item} args:id !seen\n    text \"{{^cost}}\" fmt:usd\n"));
        assert!(m.words().contains("Cellar") && !m.words().contains("$80"), "{item}");
        press(&mut m, "Cellar");
        assert!(m.words().contains("$80") && !m.words().contains("$1,200"), "{item}\n{}", m.words());
        assert_eq!((m.get("at"), heard(&m)[0].1.clone()), (json!(["Cellar"]), json!({ "id": 9 })), "{item}");
    }
}

#[test]
fn a_menu_of_rows() {
    let said = |m: &mut Made| match m.at("n1.menu").part {
        Part::Menu { items, .. } => items.iter().map(|i| (i.id.clone(), i.label.clone())).collect::<Vec<_>>(),
        p => panic!("no menu: {p:?}"),
    };
    let mut m = made("menu \"Go to\" @rooms args:id !went\n  item ^called value:^id args:id !go\n");
    let all = said(&mut m);
    assert_eq!(all.iter().map(|i| i.1.as_str()).collect::<Vec<_>>(), ["Attic", "Cellar"]);
    m.choose("n1.menu", &all[1].0);
    assert_eq!(heard(&m), [("go".into(), json!({ "id": 9 }), Value::Null), ("went".into(), json!({ "id": 9 }), json!(9))], "its menu hears which, in its row");
    // With no element to say them, by their own fields.
    let mut m = Made::with("menu \"Go to\" @rooms !went\n", json!({ "rooms": ["Attic", { "id": 9, "name": "Cellar", "icon": "sun" }, { "id": 5, "name": "Yard", "disabled": true }] }));
    let all = said(&mut m);
    assert_eq!(all.iter().map(|i| i.1.as_str()).collect::<Vec<_>>(), ["Attic", "Cellar", "Yard"]);
    m.choose("n1.menu", &all[1].0);
    m.choose("n1.menu", &all[2].0);
    assert_eq!(heard(&m).iter().map(|h| (h.0.as_str(), h.2.clone())).collect::<Vec<_>>(), [("went", json!(9))]);
}

#[test]
fn bars_of_rows() {
    let mut m = made("toolbar @rooms\n  button ^called args:id !go\n  button icon:x label:Shut args:id !shut\n");
    let v = m.view();
    let Part::Flow { dir: Dir::Across, .. } = v.part else { panic!("{}", m.outline()) };
    assert_eq!(v.kids.len(), 4, "along the bar, no row's in a column of its own\n{}", m.outline());
    press(&mut m, "Cellar");
    assert_eq!(heard(&m)[0].1, json!({ "id": 9 }));

    let mut m = made("nav @rooms\n  link ^called href:^way\n");
    let out = { let id = key(&mut m, "Cellar"); m.press(&id) };
    assert!(out.contains(&Effect::Open { href: "Down".into() }), "{out:?}");

    let mut m = made("nav @rooms\n  item ^called\n    link \"See it\" href:^way\n");
    let id = key(&mut m, "Attic");
    m.press(&id);
    let id = key(&mut m, "Cellar");
    m.press(&id);
    let open = |m: &mut Made| { let v = m.view(); let mut n = 0; each(&v, &mut |v| n += usize::from(matches!(v.part, Part::Popup { open: true, .. }))); n };
    assert_eq!(open(&mut m), 1, "one at a time, whichever row it's of");
}

#[test]
fn a_tree_is_said_at_every_level() {
    let files = json!({ "files": [
        { "id": "s", "file": "src", "size": 0, "children": [{ "id": "a", "file": "a.rs", "size": 1200, "seen": true }, { "id": "b", "file": "b.rs", "size": 80 }] },
        { "id": "r", "file": "readme", "size": 40 },
    ] });
    let mut m = Made::with("tree #at @files\n  item ^file \"{^size} B\" icon:sun open:\"yes\" args:id !show\n    badge \"new\" when:^seen\n", files);
    assert_eq!(m.words(), "src\n0 B\na.rs\n1,200 B\nNEW\nb.rs\n80 B\nreadme\n40 B", "{}", m.outline());
    press(&mut m, "b.rs");
    assert_eq!((m.get("at"), heard(&m)), (json!("b"), vec![("show".into(), json!({ "id": "b" }), json!("b"))]));
    m.answer(Ok(json!({}))).clear();
    press(&mut m, "b.rs");
    assert_eq!(heard(&m).len(), 2, "pressed again, it does it again");
}

#[test]
fn a_line_holds_more_than_its_name() {
    for list in ["listbox #at", "command"] {
        let mut m = made(&format!("{list} @rooms\n  item ^called args:id !go\n    meter ^cost max:2000\n"));
        let line = { let id = key(&mut m, "Cellar"); m.at(&id) };
        assert!(find(&line, &|v| matches!(v.part, Part::Meter { .. })).is_some(), "{list}\n{}", m.outline());
    }
}

#[test]
fn a_second_string_is_in_its_format() {
    let mut m = made("col @rooms\n  item ^called \"{^cost} a week\" fmt:usd\n  title \"{^called}\" \"{^cost} a week\" fmt:usd\n  stat \"Rent\" \"{^cost} a week\" fmt:usd\n  checkbox #paid \"Paid\" \"{^cost} a week\" fmt:usd\n");
    assert_eq!(m.words().matches("$80 a week").count(), 4, "{}", m.words());
    let mut m = made("table @rooms\n  column \"Rent\" \"{^cost} a week\" fmt:usd\n");
    assert!(m.words().contains("$1,200.50 a week"), "{}", m.words());
    let mut m = made("kv @rooms fmt:usd\n  item ^called \"{^cost} a week\"\n  item \"Alone\" ^cost\n");
    assert_eq!(m.words(), "Attic: $1,200.50 a week\nAlone: $1,200.50\nCellar: $80 a week\nAlone: $80");
}

#[test]
fn moved_by_hand_its_value_is_the_same_row() {
    let mut m = made("listbox #at @rooms\n  item ^called value:^id args:id !go\n");
    m.send("n1", Event::Key { key: "End".into() });
    assert_eq!((m.get("at"), heard(&m)), (json!(9), vec![("go".into(), json!({ "id": 9 }), json!(9))]), "the arrows pick, so they do what picking does");
}
