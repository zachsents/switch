//! Colors as numbers: read from CSS, mixed, and moved until words read on them.

use crate::env::Look;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rgb {
    pub r: f32,
    pub g: f32,
    pub b: f32,
    pub a: f32,
}

impl Rgb {
    /// A color as people and data write one: "#1e5ac8", "1E5AC8", "rgb(30 90 200)", "teal".
    pub fn of(s: &str) -> Option<Rgb> {
        let s = s.trim();
        let [r, g, b, a] = csscolorparser::parse(s).ok()?.to_array();
        Some(Rgb { r, g, b, a })
    }

    pub fn hex(self) -> String {
        let [r, g, b, a] = [self.r, self.g, self.b, self.a].map(|v| (v.clamp(0., 1.) * 255.).round() as u8);
        if a == 255 { format!("#{r:02x}{g:02x}{b:02x}") } else { format!("#{r:02x}{g:02x}{b:02x}{a:02x}") }
    }

    /// Part of the way to another.
    pub fn mix(self, to: Rgb, by: f32) -> Rgb {
        let m = |a: f32, b: f32| a + (b - a) * by;
        Rgb { r: m(self.r, to.r), g: m(self.g, to.g), b: m(self.b, to.b), a: m(self.a, to.a) }
    }

    /// Relative luminance (WCAG).
    pub fn light(self) -> f32 {
        let c = |v: f32| if v <= 0.040_45 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) };
        0.2126 * c(self.r) + 0.7152 * c(self.g) + 0.0722 * c(self.b)
    }

    pub fn contrast(self, on: Rgb) -> f32 {
        let (a, b) = (self.light(), on.light());
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    /// The same, moved toward an ink until it reads on a ground.
    pub fn reads(self, ink: Rgb, on: Rgb, least: f32) -> Rgb {
        (0..=10).map(|i| self.mix(ink, i as f32 / 10.)).find(|c| c.contrast(on) >= least).unwrap_or(ink)
    }

    /// Hue (0 to 360), saturation and value (0 to 1).
    pub fn hsv(self) -> (f32, f32, f32) {
        let [h, s, v, _] = csscolorparser::Color::new(self.r, self.g, self.b, 1.).to_hsva();
        (if h.is_nan() { 0. } else { h }, s, v)
    }

    pub fn from_hsv(h: f32, s: f32, v: f32) -> Rgb {
        let [r, g, b, _] = csscolorparser::Color::from_hsva(h, s, v, 1.).to_array();
        Rgb { r, g, b, a: 1. }
    }
}

/// Jot's tones in Switch's lamps.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Neutral,
    Accent,
    Positive,
    Warning,
    Danger,
    Info,
    Muted,
}

impl Tone {
    pub const ALL: [(&str, Tone); 7] = [("neutral", Tone::Neutral), ("accent", Tone::Accent), ("positive", Tone::Positive), ("warning", Tone::Warning), ("danger", Tone::Danger), ("info", Tone::Info), ("muted", Tone::Muted)];

    pub fn of(s: &str) -> Option<Tone> {
        Tone::ALL.into_iter().find(|(name, _)| *name == s).map(|(_, t)| t)
    }

    /// The lamp itself: a bar, a dot, an edge.
    pub fn lamp(self, l: &Look) -> String {
        match self {
            Tone::Neutral => l.ink.clone(),
            Tone::Accent | Tone::Positive => l.go.clone(),
            Tone::Warning => l.needs.clone(),
            Tone::Danger => l.danger.clone(),
            Tone::Info => l.series.first().cloned().unwrap_or_else(|| l.ink.clone()),
            Tone::Muted => l.ink3.clone(),
        }
    }

    /// Words in it: the lamp, toward the ink until they read.
    pub fn ink(self, l: &Look) -> String {
        match self {
            Tone::Neutral => l.ink.clone(),
            Tone::Muted => l.ink2.clone(),
            _ => reads(&self.lamp(l), l, &l.bg),
        }
    }

    /// A ground of it, for words in its ink.
    pub fn soft(self, l: &Look) -> String {
        match self {
            Tone::Neutral | Tone::Muted => l.hover.clone(),
            _ => tint(&self.lamp(l), l),
        }
    }

    pub fn line(self, l: &Look) -> String {
        match self {
            Tone::Neutral | Tone::Muted => l.section.clone(),
            _ => self.lamp(l),
        }
    }
}

/// A color washed over the background: 12% of it, 18% in the dark.
pub fn tint(color: &str, l: &Look) -> String {
    match (Rgb::of(color), Rgb::of(&l.bg)) {
        (Some(c), Some(bg)) => bg.mix(c, if l.dark { 0.18 } else { 0.12 }).hex(),
        _ => l.hover.clone(),
    }
}

/// A color's steps for how much there is of something, least first, up to the color itself.
pub fn steps(color: &str, l: &Look) -> Vec<String> {
    match (Rgb::of(color), Rgb::of(&l.bg)) {
        (Some(c), Some(bg)) => [0.25, 0.45, 0.65, 0.82, 1.].map(|by| bg.mix(c, by).hex()).into(),
        _ => vec![],
    }
}

/// A color as words take it: toward the ink until it reads on `on`.
pub fn reads(color: &str, l: &Look, on: &str) -> String {
    match (Rgb::of(color), Rgb::of(&l.ink), Rgb::of(on)) {
        (Some(c), Some(ink), Some(on)) => c.reads(ink, on, 4.5).hex(),
        _ => l.ink.clone(),
    }
}

/// Black or white, whichever reads better on a color.
pub fn on(color: &str) -> String {
    let (white, black) = (Rgb { r: 1., g: 1., b: 1., a: 1. }, Rgb { r: 0., g: 0., b: 0., a: 1. });
    Rgb::of(color).map_or(black, |c| if c.contrast(white) >= c.contrast(black) { white } else { black }).hex()
}

/// A color a widget wrote: a tone's, or CSS's.
pub fn named(s: &str, l: &Look) -> Option<String> {
    Tone::of(s).map(|t| t.lamp(l)).or_else(|| Rgb::of(s).map(Rgb::hex))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_and_written() {
        for (s, hex) in [("#1E5AC8", "#1e5ac8"), ("1E5AC8", "#1e5ac8"), ("white", "#ffffff"), ("rgb(0 0 0 / .5)", "#00000080")] {
            assert_eq!(Rgb::of(s).unwrap().hex(), hex, "{s}");
        }
        assert_eq!(Rgb::of("move-in"), None);
        let (h, s, v) = Rgb::of("#1e5ac8").unwrap().hsv();
        assert_eq!(Rgb::from_hsv(h, s, v).hex(), "#1e5ac8");
    }

    #[test]
    fn steps_go_up_to_the_color() {
        for l in [Look::default(), Look::dark()] {
            let bg = Rgb::of(&l.bg).unwrap();
            let all: Vec<f32> = steps("#1f8a5e", &l).iter().map(|s| Rgb::of(s).unwrap().contrast(bg)).collect();
            assert!(all.len() == 5 && all.windows(2).all(|w| w[0] < w[1]), "{all:?}");
            assert_eq!(steps("#1f8a5e", &l)[4], "#1f8a5e");
        }
    }

    #[test]
    fn every_tones_words_read() {
        for l in [Look::default(), Look::dark()] {
            for t in ["neutral", "accent", "positive", "warning", "danger", "info", "muted"] {
                let ink = Rgb::of(&Tone::of(t).unwrap().ink(&l)).unwrap();
                assert!(ink.contrast(Rgb::of(&l.bg).unwrap()) >= 4.5, "{t} on {}", l.bg);
            }
        }
    }
}
