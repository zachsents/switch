//! What the core sent of a widget, as a client keeps it between the copies it draws: what was done in it
//! since goes into it, so the next copy starts from what the core would answer now.

use jot_runtime::Tree;
use serde_json::{Value, json};

fn surface(messages: &mut Value) -> Option<&mut Value> {
    messages.as_array_mut()?.iter_mut().find_map(|m| m.get_mut("createSurface")).filter(|s| s.is_object())
}

/// Its own values changed, in any copy of it.
pub fn state(messages: &mut Value, values: &Value) {
    let ids = Tree::read(messages).ids;
    let Some(s) = surface(messages) else { return };
    for (id, v) in values.as_object().into_iter().flatten() {
        s["dataModel"][id] = v.clone();
        // One no component declares is known for its own only by being named: a script made it.
        if !ids.contains_key(id) {
            if !s["kept"].is_array() {
                s["kept"] = json!([]);
            }
            if let Some(kept) = s["kept"].as_array_mut().filter(|k| !k.iter().any(|k| k == id)) {
                kept.push(json!(id));
            }
        }
    }
}

/// The agent was asked: that element waits for its word.
pub fn asked(messages: &mut Value, view: &str, call: &str) {
    let Some(s) = surface(messages) else { return };
    if !s["asks"].is_array() {
        s["asks"] = json!([]);
    }
    s["asks"].as_array_mut().into_iter().for_each(|a| a.push(json!({ "view": view, "call": call })));
}

/// The agent gave its word.
pub fn answered(messages: &mut Value, call: &str) {
    if let Some(asks) = surface(messages).and_then(|s| s.get_mut("asks")?.as_array_mut()) {
        asks.retain(|a| a["call"] != call);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Env;
    use crate::event::Effect;
    use crate::made::{Made, NOW, messages};
    use crate::ui::Ui;
    use crate::view::Part;

    /// Another copy, made from what's kept.
    fn next(sent: &Value) -> Made {
        let mut ui = Ui::at(Env { me: "next".into(), zone: "UTC".into(), ..Env::default() }, NOW);
        let asked = ui.load(sent);
        Made { ui, asked }
    }

    #[test]
    fn the_next_copy_starts_from_what_was_done() {
        let source = "slider #n 0..9 =2 \"How many\"\ntext \"{#n} of {@rows.length}, {#seen}\"\n```js\nif (!state.seen) set(\"seen\", \"new\")\n```\n";
        let mut sent = messages(source, &json!({ "rows": [1, 2] }));
        assert!(next(&sent).words().contains("2 of 2, new"), "{}", next(&sent).words());
        state(&mut sent, &json!({ "n": 6, "seen": "again" }));
        state(&mut sent, &json!({ "n": 7, "seen": "since" }));
        assert!(next(&sent).words().contains("7 of 2, since"), "{}", next(&sent).words());
        assert_eq!(sent[0]["createSurface"]["kept"], json!(["seen"]), "a script's value is named, once; a `#id` isn't");
    }

    #[test]
    fn the_next_copy_waits_for_the_agent_too() {
        let mut sent = messages("button \"Delete\" ?delete\n", &json!({}));
        let waits = |sent: &Value| matches!(next(sent).at("n1").part, Part::Key { busy: true, .. });
        assert!(!waits(&sent));
        let effects = next(&sent).press("n1");
        let Some((view, call)) = effects.iter().find_map(|e| match e { Effect::Ask { view, call, .. } => Some((view, call)), _ => None }) else { panic!("it asked {effects:?}") };
        asked(&mut sent, view, call);
        assert!(waits(&sent));
        answered(&mut sent, "another");
        assert!(waits(&sent));
        answered(&mut sent, call);
        assert!(!waits(&sent));
    }
}
