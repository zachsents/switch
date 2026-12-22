//! Switch's charts: plain data in, drawn in the house look. Bar, line, area and scatter charts, a
//! sparkline and a histogram on two axes (cartesian.rs), a donut, a calendar heatmap and a meter;
//! each draws nothing when nothing it was given reads.

pub mod calendar;
pub mod cartesian;
pub mod data;
pub mod donut;
pub mod figures;
mod locale;
pub mod meter;
mod parts;
mod scale;

/// How a chart is shown, whichever chart: how its figures read, its height in CSS pixels (its axes in
/// it), how high its scale goes, a red line across at a value, the figures its scale is marked at (none:
/// round steps), the label or point that stands out, and whether each mark says its value.
#[derive(Clone, Debug)]
pub struct Shown {
    pub fig: figures::Figures,
    pub height: f32,
    pub max: Option<f64>,
    pub limit: Option<f64>,
    pub marks: Vec<f64>,
    pub lit: Option<usize>,
    pub said: bool,
}

impl Default for Shown {
    fn default() -> Self {
        Shown { fig: figures::Figures::default(), height: parts::HEIGHT, max: None, limit: None, marks: vec![], lit: None, said: false }
    }
}

