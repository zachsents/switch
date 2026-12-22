//! What the engine makes of widgets as the core sends them: `<name>.new.json` in one folder, and for
//! each, on each form, `<name>.<form>.json` in another: its view, what it asks for, whether it's empty, and
//! how much each canvas drew in its first second, in how long.
//!
//! pair --in DIR --out DIR [--now MS] [--form desk,phone] [--spot chat] [--width 400] [--dark] name…

use serde_json::{Value, json};
use switch_view::env::{Env, Form, Look, Spot};
use switch_view::view::{Len, Part};
use switch_view::{Ui, View, ui};

/// Each canvas and shader in a view, with the box an app would give it.
fn drawn(v: &View, wide: f32, out: &mut Vec<(String, bool, f32, f32)>) {
    if matches!(v.part, Part::Canvas { .. } | Part::Shader { .. }) {
        let w = if let Some(Len::Pt(w)) = v.style.w { w.min(wide) } else { wide };
        let h = if let Some(Len::Pt(h)) = v.style.h { h } else { w / v.style.aspect.unwrap_or(16. / 9.) };
        out.push((v.id.clone(), matches!(v.part, Part::Canvas { .. }), w, h));
    }
    v.kids.iter().for_each(|k| drawn(k, wide, out));
}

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
            let mut boxes = vec![];
            drawn(&Ui::view(&mut ui), width.unwrap_or(400.), &mut boxes);
            let mut canvases = vec![];
            for (id, script, w, h) in boxes {
                let start = std::time::Instant::now();
                let mut shapes = 0;
                for t in [0., 0.5, 1.] {
                    let frame = ui::Frame { w, h, scale: 2., t };
                    shapes = if script { ui.canvas(&id, frame).ops.len() } else { ui.shader(&id, frame).len() };
                }
                canvases.push(json!({ "id": id, "w": w, "h": h, "shapes": shapes, "ms": start.elapsed().as_millis() as u64 }));
            }
            asked.extend(ui.tick(now + 2000.));
            let made = json!({ "view": &*Ui::view(&mut ui), "effects": asked, "empty": ui.empty(), "meta": ui.meta(), "wake": ui.wake(), "canvases": canvases });
            std::fs::write(format!("{to}/{name}.{form}.json"), serde_json::to_string_pretty(&made).unwrap()).unwrap();
        }
    }
}
