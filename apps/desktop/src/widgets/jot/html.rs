//! What only a page draws: HTML an agent wrote, its own scripts never run, in a page as tall as what's
//! in it; and a live picture at an address (`Feed`'s `src`), in one that shows only that. A
//! page that's gone for good says so where it was, with Retry.

use std::hash::{Hash, Hasher};
use std::rc::Rc;

use futures::StreamExt;
use gpui::{AnyElement, App, Context, Entity, IntoElement, ParentElement, Styled, Window, div, px};
use serde_json::Value;
use switch_ui::look::u;
use switch_view::env::Spot;
use switch_view::view::{Feed, View};

use super::draw::Pen;
use super::on;
use crate::webview::{self, Sandbox, Source, WebView};
use crate::widgets::media::safe_url;
use crate::widgets::palette;

/// What tells one page's words from another's.
pub fn sig_of(html: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    html.hash(&mut h);
    h.finish()
}

/// The page with what it may load first in its head: nothing but its own words, and pictures, fonts,
/// styles and sounds from the hosts `allowed`. It's parsed as a browser parses it (so a `<head>` in a
/// comment, a title or an attribute is only words) and written out again.
fn with_csp(html: &str, allowed: &[String]) -> String {
    use html5ever::{LocalName, QualName, ns};
    use scraper::{Html, Node, Selector};
    let from: String = allowed.iter().map(|d| d.trim()).filter(|d| !d.is_empty() && !d.contains([';', '"', '\'']) && !d.contains(char::is_whitespace)).map(|d| format!(" {d}")).collect();
    let csp = format!(
        "default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:{from}; style-src 'self' 'unsafe-inline' blob: data:{from}; img-src 'self' data: blob:{from}; font-src 'self' data: blob:{from}; media-src 'self' data: blob:{from}; connect-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'none';"
    );
    let mut doc = Html::parse_document(html);
    let head = Selector::parse("head").ok().and_then(|s| doc.select(&s).next().map(|h| h.id()));
    let attr = |name: &str, value: &str| html5ever::Attribute { name: QualName::new(None, ns!(), LocalName::from(name)), value: value.into() };
    let meta = scraper::node::Element::new(QualName::new(None, ns!(html), LocalName::from("meta")), vec![attr("http-equiv", "Content-Security-Policy"), attr("content", &csp)]);
    if let Some(id) = head
        && let Some(mut h) = doc.tree.get_mut(id)
    {
        h.prepend(Node::Element(meta));
    }
    doc.html()
}

#[derive(Default)]
struct Page {
    view: Option<Rc<WebView>>,
    sig: u64,
    lost: bool,
    high: f32,
}

impl Page {
    fn show(&mut self, html: &str, allowed: &[String], wheel: bool, name: &str, window: &mut Window, cx: &mut Context<Self>) {
        let sig = sig_of(html);
        if sig == self.sig && (self.view.is_some() || self.lost) {
            return;
        }
        self.sig = sig;
        self.lost = false;
        let page = with_csp(html, allowed);
        let Some(view) = WebView::new(window, Source::Sandboxed { html: &page, sandbox: Sandbox::default(), allowed }, &[], cx) else {
            (self.view, self.lost) = (None, true);
            return;
        };
        view.named(name);
        view.forward_wheel(wheel);
        if let Some(mut inbox) = view.messages() {
            let mine = Rc::downgrade(&view);
            cx.spawn_in(window, async move |this, cx| {
                while let Some(text) = inbox.next().await {
                    let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
                    let heard = this.update_in(cx, |p, window, cx| {
                        if let Some(h) = m.get("height").and_then(Value::as_f64) {
                            let h = h.clamp(0., 20_000.) as f32;
                            if (h - p.high).abs() > 0.5 {
                                p.high = h;
                                cx.notify();
                            }
                        }
                        if let Some(href) = m.get("open").and_then(Value::as_str) {
                            on::open(href, window, cx);
                        }
                    });
                    if heard.is_err() {
                        return;
                    }
                }
                // They end with the page still here only when it's gone for good.
                this.update(cx, |p, cx| {
                    if p.view.as_ref().is_some_and(|v| Rc::as_ptr(v) == mine.as_ptr()) {
                        (p.view, p.lost) = (None, true);
                        cx.notify();
                    }
                })
                .ok();
            })
            .detach();
        }
        self.view = Some(view);
    }
}

fn paged(tag: &str, html: &str, allowed: &[String], v: &View, p: &Pen, window: &mut Window, cx: &mut App) -> Entity<Page> {
    let page = p.at(&v.id).state(tag, window, cx, |_, _| Page { high: 20., ..Page::default() });
    let name = format!("{}:{}", p.key, v.id);
    let wheel = p.spot != Spot::Window;
    page.update(cx, |pg, cx| pg.show(html, allowed, wheel, &name, window, cx));
    page
}

fn gone(page: Entity<Page>, v: &View, p: &Pen, cx: &App) -> AnyElement {
    let me = p.me.clone();
    crate::boundary::cant_show(
        &format!("{}:{}", p.key, v.id),
        move |cx| {
            page.update(cx, |p, _| p.lost = false);
            me.update(cx, |_, cx| cx.notify()).ok();
        },
        cx,
    )
}

/// The word the app's own script is marked with, made anew each time the app opens: the page runs that
/// script and no other, so nothing an agent wrote in it does (a script, an `onclick`, a `javascript:`).
fn mark() -> &'static str {
    static MARK: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());
    &MARK
}

/// The page an agent's HTML is in: the app's type and inks, what it says of its height, its links
/// pressed in the app's own way.
fn dressed(html: &str, p: &Pen) -> String {
    let l = p.look;
    let size = 13. * l.zoom;
    format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="script-src 'nonce-{mark}'; object-src 'none'; base-uri 'none'; frame-src 'none'">{theme}<style>
html,body{{margin:0;background:transparent;overflow:hidden}}
body{{font:{size}px/{line}px -apple-system,"Segoe UI Variable","Segoe UI",sans-serif;color:var(--ink);overflow-wrap:anywhere;-webkit-font-smoothing:antialiased}}
#all{{display:flow-root}}
#all>:first-child{{margin-top:0}}#all>:last-child{{margin-bottom:0}}
p,ul,ol,pre,table,blockquote{{margin:0 0 8px}}h1,h2,h3,h4{{font-size:1.077em;line-height:1.43;font-weight:600;margin:12px 0 4px}}
a{{color:inherit;text-underline-offset:2px}}img,svg,video{{max-width:100%;height:auto}}
code,pre{{font-family:Menlo,Consolas,monospace;font-size:.923em}}pre{{overflow-x:auto}}
table{{border-collapse:collapse}}td,th{{border:1px solid var(--line-2);padding:4px 8px;text-align:left;font-weight:inherit}}th{{color:var(--ink2)}}
</style></head><body><div id="all">{html}</div><script nonce="{mark}">
const all=document.getElementById("all"),say=(m)=>window.parent.postMessage(m,"*");
const tell=()=>say({{height:Math.ceil(all.getBoundingClientRect().height)}});
new ResizeObserver(tell).observe(all);addEventListener("load",tell);tell();
addEventListener("click",(e)=>{{const a=e.target.closest&&e.target.closest("a[href]");if(a){{e.preventDefault();say({{open:a.getAttribute("href")}})}}}},true);
</script></body></html>"#,
        mark = mark(),
        theme = palette::theme_css(&l),
        line = 16. * l.zoom,
    )
}

pub fn html(v: &View, html: &str, p: &Pen, window: &mut Window, cx: &mut App) -> AnyElement {
    if p.ghost {
        return div().into_any_element();
    }
    // Its pictures come from the web, as an Image's do.
    let page = paged("html", &dressed(html, p), &["https:".to_string()], v, p, window, cx);
    let (view, high) = {
        let pg = page.read(cx);
        (pg.view.clone(), pg.high)
    };
    match view {
        Some(view) => {
            view.set_title(if v.said.label.is_empty() { "Page" } else { &v.said.label });
            let own = v.style.h.is_some();
            webview::slot(view, (!own).then(|| px(high)))
        }
        None => gone(page, v, p, cx),
    }
}

/// What a live picture's address shows it with, by its kind or how it ends.
pub fn kind_of(kind: &str, src: &str) -> &'static str {
    let path = src.split(['?', '#']).next().unwrap_or_default().to_lowercase();
    match kind {
        "still" => "still",
        "hls" => "hls",
        "whep" => "whep",
        "mjpeg" => "mjpeg",
        _ if path.ends_with(".m3u8") => "hls",
        _ if path.ends_with("/whep") => "whep",
        _ if [".jpg", ".jpeg", ".png", ".webp"].iter().any(|e| path.ends_with(e)) => "still",
        _ => "mjpeg",
    }
}

pub fn stream(v: &View, f: &Feed, p: &Pen, window: &mut Window, cx: &mut App) -> Option<AnyElement> {
    let l = p.look;
    let said = |words: &str| Some(div().absolute().size_full().flex().items_center().justify_center().text_size(u(12.)).line_height(u(16.)).text_color(l.white).child(words.to_string()).into_any_element());
    let kind = kind_of(&f.kind, &f.src);
    // The app's pages have no peer connections: they'd reach out past what a page may load.
    if kind == "whep" {
        return said("Can't show this camera here");
    }
    let Some(src) = safe_url(&f.src, cx) else { return said("No picture") };
    let host = url::Url::parse(&src).ok().and_then(|u| Some(format!("{}://{}", u.scheme(), u.host_str()?)));
    let at = src.replace('&', "&amp;").replace('"', "&quot;");
    let inside = match kind {
        "hls" => format!(r#"<video src="{at}" autoplay muted playsinline></video>"#),
        // Asked for again once the last one's in, no sooner than its time.
        "still" => format!(
            r#"<img src="{at}"><script>const i=document.querySelector("img"),src=i.src,every={every};let was=Date.now();
const again=()=>setTimeout(()=>{{was=Date.now();const n=new Image();n.onload=()=>{{i.src=n.src;again()}};n.onerror=again;n.src=src+(src.includes("?")?"&":"?")+"t="+was}},Math.max(0,every-(Date.now()-was)));again();</script>"#,
            every = f.every.max(100)
        ),
        _ => format!(r#"<img src="{at}">"#),
    };
    let html = format!(r#"<!doctype html><html><head><meta charset="utf-8"><style>html,body{{margin:0;height:100%;background:#000;overflow:hidden}}img,video{{display:block;width:100%;height:100%;object-fit:contain}}</style></head><body>{inside}</body></html>"#);
    let page = paged("stream", &html, &host.into_iter().collect::<Vec<_>>(), v, p, window, cx);
    let view = page.read(cx).view.clone();
    Some(match view {
        Some(view) => {
            view.passthrough(true);
            if !f.label.is_empty() {
                view.set_title(&f.label);
            }
            div().absolute().size_full().child(webview::slot(view, None)).into_any_element()
        }
        None => gone(page, v, p, cx),
    })
}

#[cfg(test)]
mod tests {
    use super::kind_of;

    #[test]
    fn a_live_picture_is_shown_by_its_kind_or_its_address() {
        assert_eq!(kind_of("", "https://cam.example/live/index.m3u8?t=1"), "hls");
        assert_eq!(kind_of("", "https://cam.example/snap.JPG"), "still");
        assert_eq!(kind_of("", "https://cam.example/stream"), "mjpeg");
        assert_eq!(kind_of("still", "https://cam.example/stream"), "still");
        assert_eq!(kind_of("", "https://cam.example/door/whep"), "whep");
    }
}
