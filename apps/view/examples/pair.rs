//! What the engine makes of widgets as the core sends them: `<name>.new.json` in one folder, and for
//! each, on each form, `<name>.<form>.json` in another: its view, what it asks for, whether it's empty.
//!
//! pair --in DIR --out DIR [--now MS] [--form desk,phone] [--spot chat] [--width 400] [--dark] name…

use serde_json::{Value, json};
use switch_view::env::{Env, Form, Look, Spot};
use switch_view::{Ui, ui};

fn main() {
    let (mut from, mut to, mut now, mut forms, mut spot, mut width, mut dark, mut names) = (String::new(), String::new(), 0., "desk,phone".to_string(), "chat".to_string(), None, false, vec![]);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut next = || args.next().unwrap_or_default();
        match a.as_str() {
            "--in" => from = next(),
            "--out" => to = next(),
            "--now" => now = next().parse().unwrap_or(0.),
            "--form" => forms = next(),
            "--spot" => spot = next(),
            "--width" => width = next().parse().ok(),
            "--dark" => dark = true,
            _ => names.push(a),
        }
    }
    std::fs::create_dir_all(&to).unwrap();
    for name in names {
        let read = std::fs::read_to_string(format!("{from}/{name}.new.json")).unwrap_or_else(|e| panic!("{name}: {e}"));
        let messages: Value = serde_json::from_str(&read).unwrap();
        for form in forms.split(',') {
            let env = Env {
                me: "pair".into(),
                look: if dark { Look::dark() } else { Look::default() },
                form: if form == "phone" { Form::Phone } else { Form::Desk },
                spot: match spot.as_str() {
                    "column" => Spot::Column,
                    "window" => Spot::Window,
                    "tile" => Spot::Tile,
                    _ => Spot::Chat,
                },
                width,
                zone: "UTC".into(),
                ..Env::default()
            };
            let mut ui = ui::Ui::at(env, now);
            let mut asked = ui.load(&messages);
            // What it does by itself in its first second (a model's build, a chart's picture).
            asked.extend(ui.tick(now + 1000.));
            let made = json!({ "view": &*Ui::view(&mut ui), "effects": asked, "empty": ui.empty(), "meta": ui.meta(), "wake": ui.wake() });
            std::fs::write(format!("{to}/{name}.{form}.json"), serde_json::to_string_pretty(&made).unwrap()).unwrap();
        }
    }
}
