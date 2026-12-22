//! Where a widget is drawn, and what it's drawn with: what a client tells `Ui` as it makes it, and
//! again whenever any of it changes.

use jot_runtime::TimeZone;
use serde::{Deserialize, Serialize};

/// The app's colors, as "#rrggbb", in the appearance shown.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Look {
    pub dark: bool,
    /// The one background, and what's under the pointer or chosen on it.
    pub bg: String,
    pub hover: String,
    pub ink: String,
    pub ink2: String,
    pub ink3: String,
    /// The hairline.
    pub hair: String,
    pub section: String,
    pub strong: String,
    /// The lamps: acts, needs you, running, wrong.
    pub go: String,
    pub needs: String,
    pub running: String,
    pub danger: String,
    /// A chart's series in order, and a magnitude's steps, least first.
    pub series: Vec<String>,
    pub steps: Vec<String>,
}

impl Default for Look {
    fn default() -> Self {
        let s = |v: &[&str]| v.iter().map(|c| c.to_string()).collect();
        Look {
            dark: false,
            bg: "#ffffff".into(),
            hover: "#ebebeb".into(),
            ink: "#0a0a0a".into(),
            ink2: "#555555".into(),
            ink3: "#757575".into(),
            hair: "#e0e0e0".into(),
            section: "#a8a8a8".into(),
            strong: "#0a0a0a".into(),
            go: "#00744a".into(),
            needs: "#ffc000".into(),
            running: "#f26419".into(),
            danger: "#d42a1f".into(),
            series: s(&["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948"]),
            steps: s(&["#cde2fb", "#9ec5f4", "#5598e7", "#256abf", "#104281"]),
        }
    }
}

/// What it's held in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Form {
    /// A pointer and a keyboard, lines 24 high.
    #[default]
    Desk,
    /// Fingers, lines 44 high.
    Phone,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Keys {
    /// ⌘ is `mod`.
    #[default]
    Mac,
    /// Ctrl is.
    Other,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Spot {
    /// In a chat's line, or an item.
    #[default]
    Chat,
    /// In a space's column of widgets: an empty state doesn't draw.
    Column,
    /// In a window of its own, which gives it its size.
    Window,
    /// A small tile (Home's, the sidebar's).
    Tile,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Env {
    /// A name nothing else has (a UUID, new for each `Ui`): what the widget's calls are named from.
    pub me: String,
    pub look: Look,
    pub form: Form,
    pub keys: Keys,
    pub spot: Spot,
    /// The room it has across, in points at the standard text size.
    pub width: Option<f32>,
    /// An agent's view (its actions go to the agent) or an extension's (they're its tools).
    pub agent: bool,
    /// Motion is reduced.
    pub still: bool,
    /// The person's time zone by name ("America/Los_Angeles"); empty, the system's (a phone's app can't
    /// read that itself).
    pub zone: String,
}

impl Env {
    pub(crate) fn time_zone(&self) -> TimeZone {
        TimeZone::get(&self.zone).unwrap_or_else(|_| TimeZone::system())
    }
}
