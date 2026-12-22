//! A 3D model in the studio (`model3d.rs`), edge to edge at the shape it takes and turned by a drag.

use gpui::{AnyElement, App, Entity, IntoElement, ParentElement, Styled, div, prelude::FluentBuilder, px};

use switch_ui::look::{Look, u};
use crate::model3d::ModelView;

pub fn hex(s: &str) -> Option<u32> {
    let h = s.trim().trim_start_matches('#');
    (h.len() == 6).then(|| u32::from_str_radix(h, 16).ok()).flatten()
}

/// The model in its frame, at the shape it takes, a mark in its corner when its build `failed`.
pub fn studio(view: Entity<ModelView>, failed: bool, l: &Look, cx: &App) -> AnyElement {
    let shape = view.read(cx).shape().unwrap_or(1.6).clamp(4. / 3., 2.);
    let mut frame = div().relative().w_full().overflow_hidden();
    frame.style().aspect_ratio = Some(shape);
    frame
        .child(view)
        .when(failed, |d| d.child(div().absolute().top(u(10.)).left(u(10.)).child(switch_ui::marks::stop(px(12.), l))))
        .into_any_element()
}
