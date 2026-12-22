//! What a chart is given: its series, slices and points. The series' colors come in their order,
//! never cycled.

use gpui::Hsla;

use switch_ui::look::Look;
use crate::widgets::palette;

/// The `i`th series' color (from 0), or Other's past the eighth.
pub fn color_of(l: &Look, i: usize) -> Hsla {
    palette::series(l, i + 1).unwrap_or(l.ink3)
}

/// The first series' color.
pub fn first(l: &Look) -> Hsla {
    color_of(l, 0)
}

#[derive(Clone, Debug)]
pub struct Series {
    pub name: String,
    pub color: Hsla,
    pub values: Vec<Option<f64>>,
}

/// Whether any series has a value to draw.
pub fn any_value(series: &[Series]) -> bool {
    series.iter().any(|s| s.values.iter().any(Option::is_some))
}

#[derive(Clone, Debug)]
pub struct Slice {
    pub label: String,
    pub value: f64,
    pub color: Hsla,
}

#[derive(Clone, Debug)]
pub struct Points {
    pub name: String,
    pub color: Hsla,
    pub points: Vec<Point>,
}

/// A point, and its size beside the standard dot's (its area's).
#[derive(Clone, Copy, Debug)]
pub struct Point {
    pub x: f64,
    pub y: f64,
    pub size: f32,
}

impl Point {
    pub fn radius(&self, l: &Look) -> f32 {
        super::parts::DOT * self.size.max(0.).sqrt() * l.zoom
    }
}

