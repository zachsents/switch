//! The most a widget here asks of the engine: Wispr's, dictated words on their way to a draft, a note or an
//! agent, as its extension gives it, used as a person would.

use serde_json::{Value, json};

use crate::event::Effect;
use crate::made::{Made, each, says};
use crate::view::*;

const WISPR: &str = include_str!("../../../extensions/wispr/src/compose.jot");

fn wispr() -> Made {
    Made::with(WISPR, json!({ "destinations": ["Draft", "Notes", "Switch"] }))
}

/// A tool's answer as the core posts it back: the whole result.
fn said(v: Value) -> Result<Value, &'static str> {
    Ok(json!({ "content": [{ "type": "text", "text": "x" }], "structuredContent": v }))
}

fn key(m: &mut Made, words: &str) -> View {
    let v = m.view();
    let mut got = None;
    each(&v, &mut |k| {
        if matches!(k.part, Part::Key { .. }) && k.kids.first().is_some_and(|t| says(t) == words) {
            got = Some(k.clone())
        }
    });
    got.unwrap_or_else(|| panic!("no key {words}\n{}", m.outline()))
}

fn keys(m: &mut Made) -> Vec<String> {
    let v = m.view();
    let mut out = vec![];
    each(&v, &mut |k| {
        if matches!(k.part, Part::Key { .. }) {
            out.push(format!("{}{}", k.kids.first().map(says).unwrap_or_default(), if k.said.off { " off" } else { "" }))
        }
    });
    out
}

fn go(m: &mut Made, words: &str) -> Vec<Effect> {
    let k = key(m, words);
    assert!(!k.said.off, "{words} is off");
    m.press(&k.id)
}

fn field(m: &mut Made) -> (String, Field, bool) {
    let v = m.view();
    let mut got = None;
    each(&v, &mut |k| {
        if let Part::Field(f) = &k.part {
            got = Some((k.id.clone(), f.clone(), k.said.off))
        }
    });
    got.unwrap()
}

fn selects(m: &mut Made) -> Vec<(String, Vec<String>, bool)> {
    let v = m.view();
    let mut out = vec![];
    each(&v, &mut |k| {
        if let Part::Select { value, .. } = &k.part {
            out.push((k.id.clone(), value.clone(), k.said.off))
        }
    });
    out
}

fn note(m: &mut Made) -> String {
    let v = m.view();
    let mut out = vec![];
    each(&v, &mut |k| {
        if let Part::Text(_) = &k.part
            && !k.id.ends_with(".t")
            && !k.id.ends_with(".k")
        {
            out.push(says(k))
        }
    });
    out.join("|")
}

fn write(m: &mut Made, words: &str) {
    let id = field(m).0;
    m.change(&id, json!(words));
}

fn choose(m: &mut Made, k: usize, v: &str) {
    let id = selects(m)[k].0.clone();
    m.change(&id, json!(v));
}

fn told(m: &mut Made) -> Vec<Value> {
    m.wait(6000.);
    m.asked
        .iter()
        .filter_map(|e| match e {
            Effect::State { values } => Some(values.clone()),
            _ => None,
        })
        .collect()
}

fn full(source: &str, to: &str, words: &str) -> Made {
    let mut m = wispr();
    choose(&mut m, 0, source);
    write(&mut m, words);
    choose(&mut m, 1, to);
    m
}

fn focused(e: &[Effect]) -> Vec<String> {
    e.iter()
        .filter_map(|e| match e {
            Effect::Focus { view } => Some(view.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn nothing_yet() {
    let mut m = wispr();
    assert_eq!(keys(&mut m), ["Open draft", "Clear off", "Edit off", "Preview off"]);
    assert_eq!((selects(&mut m)[0].1.len(), selects(&mut m)[1].1.len(), note(&mut m)), (0, 0, String::new()));
    let f = field(&mut m).1;
    assert_eq!((f.placeholder.as_str(), f.fixed, f.value.as_str()), ("Dictate or paste", false, ""));
    // Each of the three is needed.
    choose(&mut m, 0, "Flow");
    assert!(key(&mut m, "Preview").said.off);
    choose(&mut m, 1, "Notes");
    assert!(key(&mut m, "Preview").said.off);
    write(&mut m, "  \n ");
    assert!(key(&mut m, "Preview").said.off);
    write(&mut m, "hi");
    assert!(!key(&mut m, "Preview").said.off);
    assert_eq!(keys(&mut m), ["Open draft off", "Clear", "Edit off", "Preview"]);
    assert!(m.calls().is_empty() && m.faults().is_empty(), "{:?}", m.faults());
}

#[test]
fn over_its_length() {
    let mut m = full("Flow", "Draft", &"a".repeat(32000));
    assert!(!key(&mut m, "Preview").said.off && note(&mut m).is_empty());
    write(&mut m, &"a".repeat(32001));
    assert!(key(&mut m, "Preview").said.off);
    assert_eq!(note(&mut m), "Over 32,000 characters");
    // Counted as the page and the tool count: in UTF-16 units.
    write(&mut m, &"😀".repeat(16000));
    assert!(!key(&mut m, "Preview").said.off);
    write(&mut m, &"😀".repeat(16001));
    assert!(key(&mut m, "Preview").said.off);
    write(&mut m, "a");
    assert_eq!(note(&mut m), "");
}

#[test]
fn previewed_edited_and_sent() {
    let mut m = full("Flow", "Notes", " Buy milk ");
    let asked = go(&mut m, "Preview");
    let edit = key(&mut m, "Edit").id;
    assert_eq!(focused(&asked), [edit]);
    assert_eq!(note(&mut m), "Wispr Flow → Notes");
    assert_eq!(keys(&mut m), ["Open draft off", "Clear off", "Edit", "New note"]);
    let (_, f, off) = field(&mut m);
    assert!(f.fixed && !off, "read, not dimmed");
    assert!(selects(&mut m).iter().all(|s| s.2));
    // Edit: the keyboard goes back to the words, and the next request is another.
    let asked = go(&mut m, "Edit");
    assert_eq!(focused(&asked), [field(&mut m).0]);
    assert_eq!((note(&mut m), field(&mut m).1.fixed), (String::new(), false));
    go(&mut m, "Preview");
    let first = m.ui.store.read("ui.request.id").into_owned();
    go(&mut m, "Edit");
    go(&mut m, "Preview");
    let id = m.ui.store.read("ui.request.id").into_owned();
    assert_ne!(first, id);
    let s = id.as_str().unwrap();
    assert!(
        s.len() == 36
            && s.as_bytes()[14] == b'4'
            && b"89ab".contains(&s.as_bytes()[19])
            && s.chars().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { c == '-' } else { c.is_ascii_hexdigit() && !c.is_ascii_uppercase() }),
        "{s}"
    );
    assert!(m.calls().is_empty());
    go(&mut m, "New note");
    assert_eq!(m.calls(), vec![("route".into(), json!({ "id": id, "source": "Flow", "text": " Buy milk ", "destination": "Notes", "previous": null }))]);
    assert_eq!((note(&mut m).as_str(), keys(&mut m)), ("Submitting", ["Open draft off", "Clear off", "Edit off", "… off"].map(String::from).to_vec()));
    m.answer(said(json!({ "status": "done", "reply": "" })));
    assert_eq!((note(&mut m).as_str(), keys(&mut m)), ("Note created", ["Open draft off", "Clear off", "Edit", "Done off"].map(String::from).to_vec()));
    go(&mut m, "Edit");
    assert_eq!(keys(&mut m), ["Open draft off", "Clear", "Edit off", "Preview"]);
}

#[test]
fn each_answer() {
    for (to, answer, says, last) in [
        ("Switch", said(json!({ "status": "done", "reply": "It's 4" })), "It's 4", "Done off"),
        ("Switch", said(json!({ "status": "done", "reply": "" })), "Switch finished", "Done off"),
        ("Switch", said(json!({ "status": "incomplete" })), "Switch stopped. Check before resubmitting.", "Done off"),
        ("Draft", said(json!({ "status": "conflict" })), "Draft exists. Clear, then open draft.", "Done off"),
        ("Draft", said(json!({ "status": "done", "reply": "" })), "Draft saved", "Done off"),
        ("Draft", said(json!({ "status": "other" })), "Unconfirmed. Retry unchanged.", "Save draft"),
        ("Notes", Err("Notes unavailable"), "Unconfirmed. Retry unchanged.", "New note"),
    ] {
        let mut m = full("Selection", to, "Words");
        go(&mut m, "Preview");
        assert_eq!(note(&mut m), format!("Selection → {to}"));
        let label = match to {
            "Notes" => "New note",
            "Switch" => "Ask Switch",
            _ => "Save draft",
        };
        go(&mut m, label);
        m.answer(answer);
        assert_eq!((note(&mut m).as_str(), keys(&mut m).last().unwrap().as_str()), (says, last), "{to}\n{}", m.outline());
        if last == label {
            // Sent again as it was, its name and all.
            go(&mut m, label);
            let calls = m.calls();
            assert_eq!((calls.len(), &calls[0]), (2, &calls[1]));
        }
    }
}

#[test]
fn a_draft_saved_replaced_and_deleted() {
    let mut m = full("Flow", "Draft", "One");
    go(&mut m, "Preview");
    go(&mut m, "Save draft");
    let id = m.calls()[0].1["id"].clone();
    m.answer(said(json!({ "status": "done", "reply": "" })));
    assert_eq!(keys(&mut m), ["Open draft off", "Clear off", "Edit", "Done off"]);
    go(&mut m, "Edit");
    assert_eq!(keys(&mut m), ["Open draft off", "Delete", "Clear", "Edit off", "Preview"]);
    write(&mut m, "Two");
    go(&mut m, "Preview");
    go(&mut m, "Replace draft");
    assert_eq!(m.calls()[1].1["previous"], id);
    let id = m.calls()[1].1["id"].clone();
    m.answer(said(json!({ "status": "done", "reply": "" })));
    go(&mut m, "Edit");
    // Two presses.
    go(&mut m, "Delete");
    assert_eq!((note(&mut m).as_str(), m.calls().len()), ("Delete saved draft?", 2));
    assert_eq!(keys(&mut m), ["Open draft off", "Confirm", "Clear", "Edit", "Preview"]);
    // Taken back by Edit, by a change of the words, of where they go, and by Preview.
    go(&mut m, "Edit");
    assert_eq!((note(&mut m), keys(&mut m)[1].clone()), (String::new(), "Delete".into()));
    go(&mut m, "Delete");
    write(&mut m, "Three");
    assert_eq!(keys(&mut m)[1], "Delete");
    write(&mut m, "Two");
    assert_eq!((note(&mut m), keys(&mut m)[1].clone()), (String::new(), "Delete".into()));
    go(&mut m, "Delete");
    choose(&mut m, 1, "Notes");
    assert_eq!(keys(&mut m)[1], "Delete");
    go(&mut m, "Delete");
    go(&mut m, "Preview");
    go(&mut m, "Edit");
    assert_eq!(keys(&mut m)[1], "Delete");
    go(&mut m, "Delete");
    go(&mut m, "Confirm");
    assert_eq!(m.calls()[2], ("forget".into(), json!({ "id": id })));
    assert!(keys(&mut m).iter().all(|k| k.ends_with(" off")), "{:?}", keys(&mut m));
    m.answer(Err("Cannot remove draft"));
    assert_eq!((note(&mut m).as_str(), keys(&mut m)[1].clone()), ("Deletion unconfirmed", "Delete".into()));
    go(&mut m, "Delete");
    go(&mut m, "Confirm");
    m.answer(said(json!({ "deleted": false })));
    assert_eq!((note(&mut m).as_str(), keys(&mut m)[1].clone()), ("Draft changed", "Delete".into()));
    go(&mut m, "Delete");
    go(&mut m, "Confirm");
    m.answer(said(json!({ "deleted": true })));
    assert_eq!((note(&mut m).as_str(), keys(&mut m)), ("Draft deleted", ["Open draft off", "Clear", "Edit off", "Preview"].map(String::from).to_vec()));
    assert_eq!(field(&mut m).1.value, "Two");
}

#[test]
fn a_draft_opened() {
    let mut m = wispr();
    go(&mut m, "Open draft");
    assert_eq!(m.calls(), vec![("restore".into(), json!({}))]);
    assert!(keys(&mut m).iter().all(|k| k.ends_with(" off")) && field(&mut m).1.fixed);
    m.answer(said(json!({ "draft": null })));
    assert_eq!((note(&mut m).as_str(), keys(&mut m)[0].as_str()), ("No saved draft", "Open draft"));
    go(&mut m, "Open draft");
    m.answer(Err("Cannot read draft"));
    assert_eq!(note(&mut m), "Draft unavailable");
    choose(&mut m, 1, "Notes");
    go(&mut m, "Open draft");
    m.answer(said(json!({ "draft": { "id": "abc", "source": "Selection", "text": "Kept" } })));
    assert_eq!(
        (note(&mut m), field(&mut m).1.value, selects(&mut m)[0].1.clone(), selects(&mut m)[1].1.len()),
        (String::new(), "Kept".into(), vec!["Selection".to_string()], 0)
    );
    assert_eq!(keys(&mut m), ["Open draft off", "Delete", "Clear", "Edit off", "Preview off"]);
    choose(&mut m, 1, "Draft");
    go(&mut m, "Preview");
    go(&mut m, "Replace draft");
    assert_eq!(m.calls().last().unwrap().1["previous"], json!("abc"));
}

#[test]
fn cleared_and_undone() {
    let mut m = wispr();
    go(&mut m, "Open draft");
    m.answer(said(json!({ "draft": { "id": "abc", "source": "Flow", "text": "Kept" } })));
    choose(&mut m, 1, "Switch");
    let was = m.asked.len();
    go(&mut m, "Clear");
    m.wait(50.);
    assert_eq!(focused(&m.asked[was..]), [field(&mut m).0]);
    assert_eq!((field(&mut m).1.value, selects(&mut m)[0].1.len(), selects(&mut m)[1].1.len()), (String::new(), 0, 0));
    assert_eq!(keys(&mut m), ["Open draft", "Undo", "Edit off", "Preview off"]);
    let was = m.asked.len();
    go(&mut m, "Undo");
    m.wait(50.);
    assert_eq!(focused(&m.asked[was..]), [field(&mut m).0]);
    assert_eq!(
        (field(&mut m).1.value, selects(&mut m)[0].1.clone(), selects(&mut m)[1].1.clone()),
        ("Kept".into(), vec!["Flow".to_string()], vec!["Switch".to_string()])
    );
    assert_eq!(keys(&mut m), ["Open draft off", "Delete", "Clear", "Edit off", "Preview"]);
    write(&mut m, "");
    assert_eq!(keys(&mut m)[2], "Clear off");
    assert!(m.faults().is_empty(), "{:?}", m.faults());
}

#[test]
fn its_keys_and_what_the_core_hears() {
    let mut m = full("Flow", "Draft", "Secret words");
    assert_eq!((key(&mut m, "Preview").on.shortcut, key(&mut m, "Edit").on.shortcut), ("mod+enter".into(), "".into()));
    go(&mut m, "Preview");
    assert_eq!(key(&mut m, "Edit").on.shortcut, "escape");
    assert_eq!(key(&mut m, "Save draft").on.shortcut, "mod+enter");
    go(&mut m, "Edit");
    go(&mut m, "Clear");
    let told = told(&mut m);
    assert!(told.is_empty(), "the core was told {told:?}");
    // Refreshed by its own event, it keeps what's in it.
    let mut m = full("Flow", "Draft", "Words");
    let again = crate::made::messages(WISPR, &json!({ "destinations": ["Draft", "Notes", "Switch"] }));
    m.ui.load(&again);
    assert_eq!(
        (field(&mut m).1.value, selects(&mut m)[0].1.clone(), keys(&mut m)),
        ("Words".into(), vec!["Flow".to_string()], ["Open draft off", "Clear", "Edit off", "Preview"].map(String::from).to_vec())
    );
}
