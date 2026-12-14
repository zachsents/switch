//! Extensions (the desktop's `ui/extensions-page.tsx`, `extension-add.tsx`, `extensions.ts`): what's
//! installed, each with its version, Update and Remove under the pointer; adding one by a git URL or
//! package name on top, installed on Enter or Add. Each is a call to the core's extensions tools;
//! what's installed comes by sync. Under it, folded away, Access: what else holds a credential for the
//! core (each machine's host, each extension, other agents, the tailnet), each with a quiet Revoke.

use gpui::{AnyElement, App, ElementId, Focusable, InteractiveElement, IntoElement, KeyDownEvent, ParentElement, StatefulInteractiveElement, Styled, Window, div, prelude::*, px};
use ui_sdk::components::input::Input;
use ui_sdk::kernel::ChangeOptions;

use switch_ui::kit::tip;
use crate::brain::{Credential, CredentialStatus};
use switch_ui::kit::{self, Btn};
use switch_ui::look::{Look, MONO, u};
use crate::model::model;
use crate::nav::Beat;
use crate::settings::calls::{act, mounted};
use crate::settings::devices::{live, seen, seen_label};
use crate::settings::parts::{data, head, line, notice, section};
use crate::time::{now_ms, when_of};

#[derive(Default)]
struct Page {
    installing: bool,
    install_error: Option<String>,
    /// The extension being updated or removed, while it is.
    updating: Option<String>,
    update_error: Option<String>,
    removing: Option<String>,
    remove_error: Option<String>,
    /// The add line empties once an install goes through.
    reset: bool,
    /// The words an Add was refused for (empty): Add is off until they change.
    refused: Option<String>,
    /// Access is unfolded.
    access: bool,
    revoke_error: Option<String>,
}

const ACCESS: [(&str, &str); 4] = [("host", "Host"), ("extension", "Extension"), ("peer", "Agents"), ("tailnet", "Tailnet")];

/// What holds a credential that isn't a device: hosts, agents and the tailnet by their rows, and every
/// extension installed, whose credential has no row until it's revoked.
fn holders(all: &[Credential], installed: &[String], now: f64) -> Vec<Credential> {
    let revoked: Vec<&str> = all.iter().filter(|c| c.kind == "extension" && c.status == CredentialStatus::Revoked).map(|c| c.name.as_str()).collect();
    let mut out: Vec<Credential> = all.iter().filter(|c| c.kind != "device" && c.kind != "extension" && live(c, now)).cloned().collect();
    out.extend(installed.iter().filter(|name| !revoked.contains(&name.as_str())).map(|name| {
        let made = all.iter().find(|c| c.id == format!("extension:{name}"));
        Credential {
            id: format!("extension:{name}"),
            name: name.clone(),
            kind: "extension".into(),
            scopes: vec![format!("extension:{name}")],
            status: CredentialStatus::Active,
            code: None,
            at: made.map_or(0., |c| c.at),
            until: None,
            device: None,
            seen: made.and_then(|c| c.seen),
        }
    }));
    let rank = |k: &str| ACCESS.iter().position(|(kind, _)| *kind == k).unwrap_or(ACCESS.len());
    out.sort_by(|a, b| rank(&a.kind).cmp(&rank(&b.kind)).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out
}

fn access(page: &gpui::Entity<Page>, window: &mut Window, cx: &mut App) -> AnyElement {
    let l = Look::get(cx);
    let now = now_ms();
    let b = &model(cx).read(cx).brain;
    let all: Vec<Credential> = b.credentials.values().cloned().collect();
    let held = holders(&all, &b.extensions, now);
    let open = page.read(cx).access;
    let pt = page.clone();
    let toggle = kit::press(kit::button("access-toggle", Btn::Flat, true, &l), true, move |_, _, cx| {
        pt.update(cx, |p, cx| {
            p.access = !p.access;
            cx.notify();
        });
    })
    .aria_label(if open { "Hide" } else { "Show" })
    .child(if open { "Hide" } else { "Show" });
    let mut out = div().flex().flex_col().child(head("Access", None, &l).child(div().ml_auto().flex().items_center().gap(u(8.)).child(kit::caption(div()).font_weight(gpui::FontWeight::NORMAL).text_color(l.ink3).child(held.len().to_string())).child(toggle)));
    if open {
        out = out.children(held.iter().map(|c| {
            let label = ACCESS.iter().find(|(k, _)| *k == c.kind).map_or("", |(_, label)| label);
            let at = seen(c);
            let (pr, id) = (page.clone(), c.id.clone());
            let revoke = kit::confirm_quiet(format!("revoke-{}", c.id), "Revoke", &format!("Revoke {}?", c.name), move |_, cx| {
                pr.update(cx, |p, cx| {
                    p.revoke_error = None;
                    cx.notify();
                });
                let id = id.clone();
                act(&pr, move |m, cx| m.revoke(&id, cx), |p, got, _| p.revoke_error = got.err(), cx);
            }, window, cx);
            line(&l)
                .id(ElementId::Name(format!("access-{}", c.id).into()))
                .group("line")
                .hover(switch_ui::kit::lit(&l))
                .child(div().min_w_0().flex_1().truncate().child(c.name.clone()))
                .child(data(label, Some(72.), &l))
                .child(div().id(ElementId::Name(format!("access-seen-{}", c.id).into())).when(at > 0., |d| d.tooltip(tip(when_of(at)))).child(data(if at > 0. { seen_label(at, now) } else { String::new() }, Some(72.), &l)))
                .child(div().flex_none().opacity(0.).group_hover("line", |s| s.opacity(1.)).child(revoke))
                .into_any_element()
        }));
    }
    out.into_any_element()
}

fn install(page: &gpui::Entity<Page>, source: String, cx: &mut App) {
    page.update(cx, |p, cx| {
        p.installing = true;
        p.install_error = None;
        cx.notify();
    });
    act(page, move |m, cx| m.install_extension(&source, cx), |p, got, _| {
        p.installing = false;
        match got {
            Ok(_) => p.reset = true,
            Err(e) => p.install_error = Some(e),
        }
    }, cx);
}

pub fn render(window: &mut Window, cx: &mut App) -> AnyElement {
    let l = Look::get(cx);
    let (page, fresh) = mounted("extensions-page", window, cx, |_| Page::default());
    let source = kit::field("extension-source", "", "Git URL", window, cx);
    if fresh {
        let h = source.read(cx).focus_handle(cx);
        window.focus(&h, cx);
    }
    if page.read(cx).reset {
        page.update(cx, |p, _| p.reset = false);
        source.update(cx, |i, cx| {
            i.clear(ChangeOptions::default(), window, cx);
        });
    }
    let mut extensions: Vec<crate::brain::Extension> = model(cx).read(cx).brain.extension_info.values().cloned().collect();
    extensions.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()).then_with(|| a.name.cmp(&b.name)));
    let p = page.read(cx);
    let error = p.install_error.clone().or_else(|| p.update_error.clone()).or_else(|| p.remove_error.clone()).or_else(|| p.revoke_error.clone());
    let (installing, updating, removing) = (p.installing, p.updating.clone(), p.removing.clone());
    let can = p.refused.as_deref() != Some(source.read(cx).get_value().as_ref());

    let submit = {
        let (page, source) = (page.clone(), source.clone());
        move |cx: &mut App| {
            if page.read(cx).installing {
                return;
            }
            let value = source.read(cx).get_value().to_string();
            if value.is_empty() {
                // Refused by its check: Add is off until the words change.
                page.update(cx, |p, cx| {
                    p.refused = Some(String::new());
                    cx.notify();
                });
                return;
            }
            install(&page, value.trim().to_string(), cx);
        }
    };
    let enter = submit.clone();
    let add = div()
        .flex()
        .h(u(24.))
        .items_center()
        .gap(u(10.))
        .pr(u(8.))
        .border_b(px(l.w2))
        .border_color(l.line2)
        .on_key_down(move |e: &KeyDownEvent, _, cx| {
            if e.keystroke.key == "enter" {
                enter(cx);
                cx.stop_propagation();
            }
        })
        .child(div().flex_1().min_w_0().h_full().flex().items_center().pl(u(8.)).font_family(MONO).text_size(u(11.)).line_height(u(14.)).text_color(l.ink).child(Input::root(&source, cx).text_color(l.ink).aria_label("Git URL").w_full()))
        .child(
            kit::press(kit::button("extension-add", Btn::Go, can && !installing, &l), can && !installing, move |_, _, cx| submit(cx))
                .when(installing, |d| d.child(kit::spin(Beat::step(cx), &l)))
                .aria_label("Add").child("Add"),
        );

    let rows: Vec<AnyElement> = if extensions.is_empty() {
        vec![line(&l).text_color(l.ink3).child("None").into_any_element()]
    } else {
        extensions
            .iter()
            .map(|x| {
                let name = x.name.clone();
                let up_on = updating.as_deref() != Some(&name);
                let rm_on = removing.as_deref() != Some(&name);
                let (pu, nu) = (page.clone(), name.clone());
                let (pr, nr) = (page.clone(), name.clone());
                line(&l)
                    .id(ElementId::Name(format!("extension-{name}").into()))
                    .group("line")
                    .hover(switch_ui::kit::lit(&l))
                    .when(!x.from.is_empty(), |d| d.tooltip(tip(x.from.clone())))
                    .child(div().min_w_0().truncate().child(name.clone()))
                    .child(div().ml_auto())
                    .child(data(x.version.clone(), None, &l))
                    .child(
                        div().flex_none().child(kit::press(kit::button(ElementId::Name(format!("update-{name}").into()), Btn::Key, up_on, &l).opacity(0.).group_hover("line", move |s| s.opacity(if up_on { 1. } else { 0.4 })), up_on, move |_, _, cx| {
                            pu.update(cx, |p, cx| {
                                p.updating = Some(nu.clone());
                                p.update_error = None;
                                cx.notify();
                            });
                            let nu = nu.clone();
                            act(&pu, move |m, cx| m.update_extension(&nu, cx), |p, got, _| {
                                p.updating = None;
                                p.update_error = got.err();
                            }, cx);
                        })
                        .aria_label("Update").child("Update")),
                    )
                    .child(
                        div().flex_none().child(kit::press(kit::button(ElementId::Name(format!("remove-{name}").into()), Btn::Danger, rm_on, &l).opacity(0.).group_hover("line", move |s| s.opacity(if rm_on { 1. } else { 0.4 })), rm_on, move |_, _, cx| {
                            pr.update(cx, |p, cx| {
                                p.removing = Some(nr.clone());
                                p.remove_error = None;
                                cx.notify();
                            });
                            let nr = nr.clone();
                            act(&pr, move |m, cx| m.remove_extension(&nr, cx), |p, got, _| {
                                p.removing = None;
                                p.remove_error = got.err();
                            }, cx);
                        })
                        .aria_label("Remove").child("Remove")),
                    )
                    .into_any_element()
            })
            .collect()
    };
    let body = div()
        .flex()
        .flex_col()
        .child(add)
        .when_some(error, |d, e| d.child(notice(e, &l)))
        .child(section("Installed", Some(extensions.len()), rows, &l))
        .child(access(&page, window, cx));
    kit::pane_scroll("extensions", None, body, window, cx)
}
