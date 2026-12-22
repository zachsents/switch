//! The house's measures: what a line, its words and what's between them take, on a desk and on a phone.

use serde_json::Value;

use crate::color::{self, Tone};
use crate::env::{Env, Form, Look};
use crate::view::{Align, Edge, Justify, Len, Paint, Style, Weight};
use jot_runtime::value::{number, text};

/// Words of one size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Type {
    pub size: f32,
    pub line: f32,
    pub weight: u16,
}

impl Type {
    const fn new(size: f32, line: f32, weight: u16) -> Type {
        Type { size, line, weight }
    }

    pub const fn weight(self, weight: u16) -> Type {
        Type { weight, ..self }
    }
}

#[derive(Debug)]
pub struct Sizes {
    /// A line of a list, and how far its words sit from the cell's edges.
    pub row: f32,
    pub inset: f32,
    /// Between a mark, the words and the figures on a line.
    pub gap: f32,
    pub glyph: f32,
    /// How something stands, as a mark of its own.
    pub mark: f32,
    /// How much larger than it says a picture that leads a line is.
    pub picture: f32,
    /// A key on a line, and a field.
    pub key: f32,
    pub field: f32,
    /// Figures at a line's end, a time at its start.
    pub figure: Type,
    /// What's under or after a name.
    pub small: Type,
    /// Words.
    pub body: Type,
    /// A section's name.
    pub heading: Type,
    /// What a card is about.
    pub title: Type,
    /// A number to read across a room.
    pub readout: Type,
    pub xs: Type,
    pub lg: Type,
    pub xl: Type,
    pub xxl: Type,
    pub xxxl: Type,
    pub xxxxl: Type,
}

const DESK: Sizes = Sizes {
    row: 24.,
    inset: 8.,
    gap: 10.,
    glyph: 14.,
    mark: 14.,
    picture: 1.,
    key: 22.,
    field: 28.,
    figure: Type::new(11., 14., 400),
    small: Type::new(12., 16., 400),
    body: Type::new(13., 16., 400),
    heading: Type::new(13., 16., 600),
    title: Type::new(14., 20., 600),
    readout: Type::new(22., 28., 600),
    xs: Type::new(11., 14., 400),
    lg: Type::new(15., 20., 400),
    xl: Type::new(18., 24., 400),
    xxl: Type::new(24., 30., 400),
    xxxl: Type::new(32., 38., 400),
    xxxxl: Type::new(44., 50., 400),
};

const PHONE: Sizes = Sizes {
    row: 44.,
    inset: 16.,
    gap: 10.,
    glyph: 16.,
    mark: 14.,
    picture: 7. / 6.,
    key: 32.,
    field: 46.,
    figure: Type::new(12., 16., 400),
    small: Type::new(12.5, 17., 400),
    body: Type::new(15., 20., 400),
    heading: Type::new(14., 19., 600),
    title: Type::new(15., 20., 600),
    readout: Type::new(24., 30., 600),
    xs: Type::new(11., 14., 400),
    lg: Type::new(17., 23., 400),
    xl: Type::new(20., 26., 400),
    xxl: Type::new(26., 32., 400),
    xxxl: Type::new(34., 41., 400),
    xxxxl: Type::new(46., 54., 400),
};

impl Sizes {
    /// How much larger these words are than the desk's they stand for: a width said in points for some is the desk's.
    pub fn larger(&self, size: f32) -> f32 {
        let all = |s: &Sizes| [s.figure, s.small, s.body, s.heading, s.title, s.readout, s.xs, s.lg, s.xl, s.xxl, s.xxxl, s.xxxxl];
        all(self).iter().zip(all(&DESK)).find(|(own, _)| own.size == size).map_or(1., |(own, desk)| own.size / desk.size)
    }
}

impl Env {
    pub fn sizes(&self) -> &'static Sizes {
        match self.form {
            Form::Desk => &DESK,
            Form::Phone => &PHONE,
        }
    }

    pub fn phone(&self) -> bool {
        self.form == Form::Phone
    }
}

/// A view's style tokens as they hold now, its states' over its own.
#[derive(Clone, Debug, Default)]
pub struct Tokens(pub Vec<(String, Value)>);

impl Tokens {
    pub fn get(&self, key: &str) -> Option<&Value> {
        self.0.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v).filter(|v| !v.is_null() && **v != Value::Bool(false))
    }

    pub fn has(&self, key: &str) -> bool {
        self.get(key).is_some()
    }

    pub fn said(&self, key: &str) -> String {
        self.get(key).map(|v| text(v).into_owned()).unwrap_or_default()
    }

    pub fn tone(&self) -> Option<Tone> {
        Tone::of(&self.said("tone"))
    }

    /// Steps of 4 points, or `[…]` as written.
    pub fn space(&self, key: &str) -> Option<f32> {
        match self.get(key)? {
            Value::Bool(_) => None,
            v => match number(v) {
                Some(n) => Some(n as f32 * 4.),
                None => match length(&text(v))? {
                    Len::Pt(n) => Some(n),
                    Len::Of { .. } => None,
                },
            },
        }
    }

    pub fn len(&self, key: &str) -> Option<Len> {
        let v = self.get(key)?;
        match number(v) {
            Some(n) => Some(Len::Pt(n as f32 * 4.)),
            None => length(&text(v)),
        }
    }

    pub fn size(&self, s: &Sizes) -> Option<Type> {
        Some(match self.said("size").as_str() {
            "xs" => s.xs,
            "sm" => s.small,
            "md" => s.body,
            "lg" => s.lg,
            "xl" => s.xl,
            "2xl" => s.xxl,
            "3xl" => s.xxxl,
            "4xl" => s.xxxxl,
            _ => return None,
        })
    }

    pub fn weight(&self) -> Option<u16> {
        Some(match self.said("weight").as_str() {
            "regular" => 400,
            "medium" => 500,
            "semibold" => 600,
            "bold" => 700,
            w => return w.parse().ok().filter(|w| (100..=900).contains(w)),
        })
    }

    pub fn align(&self) -> Option<Align> {
        Some(match self.said("align").as_str() {
            "start" | "left" | "top" => Align::Start,
            "center" => Align::Center,
            "end" | "right" | "bottom" => Align::End,
            "stretch" => Align::Stretch,
            "baseline" => Align::Baseline,
            _ => return None,
        })
    }

    /// Along the line: `justify:`, or an `align:between` the way agents write it.
    pub fn justify(&self) -> Option<Justify> {
        let of = |s: &str| {
            Some(match s {
                "start" => Justify::Start,
                "center" => Justify::Center,
                "end" => Justify::End,
                "between" => Justify::Between,
                "around" => Justify::Around,
                "evenly" => Justify::Evenly,
                _ => return None,
            })
        };
        of(&self.said("justify")).or_else(|| Some(of(&self.said("align"))?).filter(|j| matches!(j, Justify::Between | Justify::Around | Justify::Evenly)))
    }

    /// The box they ask for: its size, its room inside, its paint. Its layout and its words are the part's.
    pub fn frame(&self, s: &mut Style, l: &Look) {
        for (key, at) in [("w", &mut s.w), ("h", &mut s.h), ("minw", &mut s.min_w), ("maxw", &mut s.max_w), ("maxh", &mut s.max_h)] {
            if let Some(v) = self.len(key) {
                *at = Some(v);
            }
        }
        // A line of the house's is never less than one, whatever it asks for.
        s.min_h = match (s.min_h, self.len("minh")) {
            (Some(Len::Pt(own)), Some(Len::Pt(said))) => Some(Len::Pt(own.max(said))),
            (own, said) => said.or(own),
        };
        if matches!(s.w, Some(Len::Pt(_))) {
            s.keep = true;
        }
        if self.has("grow") {
            s.grow = 1.;
        }
        if let Some(p) = self.space("pad") {
            s.pad = [p; 4];
        }
        if let Some(p) = self.space("padx") {
            (s.pad[1], s.pad[3]) = (p, p);
        }
        if let Some(p) = self.space("pady") {
            (s.pad[0], s.pad[2]) = (p, p);
        }
        if let Some(v) = self.get("aspect") {
            s.aspect = ratio(&text(v));
        }
        if let Some(r) = self.get("radius") {
            s.radius = match text(r).as_ref() {
                "none" => 0.,
                "sm" => 3.,
                "md" => 4.,
                "lg" => 6.,
                "xl" => 8.,
                "full" => 999.,
                _ => self.space("radius").unwrap_or(4.),
            };
        }
        s.paint = self.paint(l, std::mem::take(&mut s.paint));
    }

    /// Its colors: `bg:` `fg:` `border` and `opacity:`.
    pub fn paint(&self, l: &Look, mut p: Paint) -> Paint {
        if let Some(v) = self.get("bg") {
            let v = text(v);
            p.bg = Tone::of(&v).map(|t| t.soft(l)).or_else(|| css(&v)).or(p.bg);
        }
        if let Some(v) = self.get("fg") {
            let v = text(v);
            p.fg = Tone::of(&v).map(|t| t.ink(l)).or_else(|| css(&v)).or(p.fg);
        }
        if let Some(v) = self.get("border") {
            let v = text(v);
            let ink = Tone::of(&v).map(|t| t.line(l)).or_else(|| v.trim_matches(['[', ']']).split(['_', ' ']).find_map(css));
            p.lines = std::array::from_fn(|_| Some(Edge { weight: Weight::Section, ink: ink.clone() }));
        }
        if let Some(o) = self.get("opacity").and_then(number) {
            p.opacity = Some(o.clamp(0., 1.) as f32);
        }
        p
    }
}

/// A color as written: `[#1e5ac8]`, `red`.
fn css(s: &str) -> Option<String> {
    color::Rgb::of(s.trim_matches(['[', ']'])).map(color::Rgb::hex)
}

/// A length as written: "full", "half", "[420px]", "[50%]", "6" (steps of 4).
pub fn length(s: &str) -> Option<Len> {
    match s {
        "full" => return Some(Len::Of { of: 1. }),
        "half" => return Some(Len::Of { of: 0.5 }),
        _ => {}
    }
    let (v, raw) = match s.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        Some(v) => (v.trim(), true),
        None => (s.trim(), false),
    };
    let end = v.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-')).unwrap_or(v.len());
    let n: f32 = v[..end].parse().ok()?;
    match v[end..].trim() {
        "" if raw => Some(Len::Pt(n)),
        "" => Some(Len::Pt(n * 4.)),
        "px" | "pt" => Some(Len::Pt(n)),
        "%" => Some(Len::Of { of: n / 100. }),
        "rem" | "em" => Some(Len::Pt(n * 16.)),
        "ch" => Some(Len::Pt(n * 7.)),
        _ => None,
    }
}

/// Width over height: "1", "16/9", "[4:3]".
pub fn ratio(s: &str) -> Option<f32> {
    let s = s.trim_matches(['[', ']']).trim();
    let r = match s.split_once(['/', ':']) {
        Some((w, h)) => w.trim().parse::<f32>().ok()? / h.trim().parse::<f32>().ok()?,
        None => match s {
            "square" => 1.,
            "video" | "wide" => 16. / 9.,
            "tall" => 0.6,
            _ => s.parse().ok()?,
        },
    };
    (r.is_finite() && r > 0.).then_some(r)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn lengths_and_shapes() {
        assert_eq!(length("[420px]"), Some(Len::Pt(420.)));
        assert_eq!(length("12"), Some(Len::Pt(48.)));
        assert_eq!(length("full"), Some(Len::Of { of: 1. }));
        assert_eq!(length("[50%]"), Some(Len::Of { of: 0.5 }));
        assert_eq!(length("[fit-content]"), None);
        assert_eq!(ratio("[16/9]"), Some(16. / 9.));
        assert_eq!(ratio("1.6"), Some(1.6));
        assert_eq!(ratio("nope"), None);
    }

    #[test]
    fn a_state_is_over_its_own() {
        let t = Tokens(vec![("tone".into(), json!("muted")), ("w".into(), json!(12)), ("tone".into(), json!("danger")), ("grow".into(), json!(false))]);
        assert_eq!(t.tone(), Some(Tone::Danger));
        assert_eq!(t.len("w"), Some(Len::Pt(48.)));
        assert!(!t.has("grow"));
        let mut s = Style::default();
        t.frame(&mut s, &Look::default());
        assert!(s.keep);
    }
}
