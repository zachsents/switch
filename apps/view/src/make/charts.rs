//! Charts: a collection's rows, or series written out, into the house's chart parts. A Vega-Lite spec goes the
//! same way as far as it says what they can draw; the core draws the rest, as a picture.

use jiff::civil::{Date, DateTime};
use jiff::tz::TimeZone;
use jot_blocks::chart::{self, Read};
use jot_runtime::format::plain;
use jot_runtime::value::Obj;
use serde_json::json;

use super::*;

const DAY: f64 = 86_400_000.;
/// How tall Vega's own picture is asked for when nothing says, points.
const PICTURE: f32 = 180.;

/// What a chart draws from: rows, and the fields that say where each goes.
#[derive(Default)]
struct Rows {
    all: Vec<Obj>,
    /// Made from `labels:` and `series:`, not a collection's: so many to a series.
    wide: bool,
    long: usize,
    /// Their labels are only counted, 1 and on.
    counted: bool,
    /// Wide data's only series, by name.
    lone: String,
    x: Option<String>,
    y: Option<String>,
    color: Option<String>,
}

/// What a field holds, by the first row that has it.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Figure,
    Moment,
    Name,
}

/// A field a prop names: `x:month`, `x:^month`, `x:"month"`.
fn field(n: &Node, key: &str) -> Option<String> {
    match n.prop(key)? {
        Expr::Field(f) => Some(f.clone()),
        e => e.word().filter(|w| !w.is_empty()).map(str::to_string),
    }
}

/// `series:` holds the data itself, rather than naming the field that parts the rows.
fn wide(n: &Node) -> bool {
    n.prop("series").is_some_and(|e| match e {
        Expr::Lit(Value::String(s)) => s.trim_start().starts_with('['),
        Expr::Lit(v) => v.is_array() || v.is_object(),
        Expr::Field(_) | Expr::Data(_) => true,
        _ => false,
    })
}

/// A list from a prop: data's, or one written out (`ticks:0,50,100`, `labels:[Mon,Tue]`).
fn list(v: &Value) -> Option<Vec<Value>> {
    let s = match v {
        Value::Array(a) => return Some(a.clone()),
        Value::Null | Value::Bool(_) => return None,
        Value::String(s) if s.is_empty() => return None,
        Value::String(s) => s.trim(),
        v => return Some(vec![v.clone()]),
    };
    let inside = s.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(s);
    if let Ok(Value::Array(a)) = serde_json::from_str(&format!("[{inside}]")) {
        return Some(a);
    }
    let one = |p: &str| {
        let t = ['"', '\''].iter().find_map(|q| p.strip_prefix(*q)?.strip_suffix(*q)).unwrap_or(p);
        match t.parse::<f64>() {
            _ if t == "null" => Value::Null,
            Ok(n) if n.is_finite() => jot_runtime::value::num(n),
            _ => Value::String(t.into()),
        }
    };
    Some(inside.split(',').map(|p| one(p.trim())).collect())
}

/// Series as they're written: `[{name, values}]`, lists, one list of figures, or `{name: values}`.
fn series(v: &Value) -> Vec<(String, Vec<Value>)> {
    let one = |v: &Value, i: usize| match v {
        Value::Array(a) => Some((format!("Series {}", i + 1), a.clone())),
        Value::Object(o) => {
            let name = ["name", "label", "title"].iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()));
            let values = [o.get("values"), o.get("data")].into_iter().flatten().find(|v| v.is_array()).or(o.get("values")).and_then(list);
            Some((name.map_or_else(|| format!("Series {}", i + 1), |v| text(v).into_owned()), values.unwrap_or_default()))
        }
        _ => None,
    };
    match v {
        Value::String(_) => list(v).map(|a| series(&Value::Array(a))).unwrap_or_default(),
        Value::Array(a) if a.iter().all(|v| !v.is_array() && !v.is_object()) => vec![(String::new(), a.clone())],
        Value::Array(a) => a.iter().enumerate().filter_map(|(i, v)| one(v, i)).collect(),
        Value::Object(o) if o.contains_key("values") => one(v, 0).into_iter().collect(),
        Value::Object(o) => o.iter().map(|(k, v)| (k.clone(), v.as_array().cloned().unwrap_or_default())).collect(),
        _ => vec![],
    }
}

/// A day, a month or a moment as data writes one: when it was, and its day.
fn moment(v: &Value, zone: &TimeZone) -> Option<(f64, Date)> {
    let s = v.as_str()?;
    let digits = |r: std::ops::Range<usize>| s.get(r).is_some_and(|p| p.bytes().all(|b| b.is_ascii_digit()));
    if !(digits(0..4) && s.as_bytes().get(4) == Some(&b'-') && digits(5..7)) {
        return None;
    }
    let at = match s.len() {
        7 => format!("{s}-01").parse::<Date>().ok()?.to_datetime(jiff::civil::Time::midnight()).to_zoned(zone.clone()).ok()?,
        10 => s.parse::<Date>().ok()?.to_datetime(jiff::civil::Time::midnight()).to_zoned(zone.clone()).ok()?,
        n if n > 10 && matches!(s.as_bytes()[10], b'T' | b' ') => match s.parse::<jiff::Timestamp>() {
            Ok(t) => t.to_zoned(zone.clone()),
            Err(_) => s.parse::<DateTime>().ok()?.to_zoned(zone.clone()).ok()?,
        },
        _ => return None,
    };
    Some((at.timestamp().as_millisecond() as f64, at.date()))
}

/// Whether each is a month, not a day in one.
fn months(all: &[&Value]) -> bool {
    all.iter().all(|v| v.as_str().is_some_and(|s| s.len() == 7 || (s.len() == 10 && s.ends_with("-01"))))
}

fn called(kind: &str) -> &'static str {
    match kind {
        "bars" => "Bar chart",
        "lines" => "Line chart",
        "area" => "Area chart",
        "scatter" => "Scatter plot",
        "donut" => "Donut chart",
        "histogram" => "Histogram",
        "sparkline" => "Sparkline",
        _ => "Calendar heatmap",
    }
}

/// A field's name as an axis says it: "kWh", "Total hours".
fn titled(f: &str) -> String {
    if f.chars().count() <= 3 {
        return f.to_uppercase();
    }
    let f = f.replace(['_', '-'], " ");
    let mut c = f.chars();
    c.next().map(|first| first.to_uppercase().chain(c).collect()).unwrap_or_default()
}

impl Rows {
    fn has(&self, f: &str) -> bool {
        self.all.iter().any(|r| r.contains_key(f))
    }

    fn kind(&self, f: &str, zone: &TimeZone) -> Kind {
        match self.all.iter().find_map(|r| r.get(f).filter(|v| !v.is_null())) {
            Some(Value::Number(_)) => Kind::Figure,
            Some(v) if moment(v, zone).is_some() => Kind::Moment,
            _ => Kind::Name,
        }
    }

    /// The first field that's fit for something, in the order the rows have them.
    fn first(&self, fit: impl Fn(&str) -> bool) -> Option<String> {
        self.all.first()?.keys().find(|k| *k != "id" && fit(k)).cloned()
    }

    /// Why a named field can't be drawn: no row has it.
    fn lacks(&self, kind: &str, what: &str, f: Option<&str>) -> Result<(), String> {
        let Some(f) = f.filter(|f| !self.has(f)) else { return Ok(()) };
        let has: Vec<&str> = self.all.first().into_iter().flat_map(|r| r.keys()).map(String::as_str).filter(|k| *k != "id").collect();
        Err(format!("{kind}: no field \"{f}\" for {what} ({})", if has.is_empty() { "the rows have no fields".into() } else { format!("the rows have: {}", has.join(", ")) }))
    }
}

/// A place along a chart: its name among the rows, what data says it is, and when or where it is to scale.
struct Along {
    key: String,
    raw: Value,
    at: Option<f64>,
}

/// What a chart's line comes to: one of the house's parts, or a spec for Vega.
enum Made {
    Chart(Chart),
    Spec(Value),
}

impl Cx<'_> {
    pub fn plot(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let rows = self.charted(n, i);
        if let Some(bind) = n.bind.as_deref().filter(|b| !rows.wide && self.ui.store.read(b).is_null()) {
            self.fault_later(n, format!("@{bind} doesn't exist: fill it with a `data @{bind}` fence, or set it from logic"));
        }
        let spark = n.kind == "sparkline";
        if rows.all.is_empty() {
            let words = if spark { String::new() } else if n.bind.is_some() || rows.wide { "No data yet".into() } else { format!("Bind rows: {} @rows", n.kind) };
            return Some(self.chartless(n, i, t, &words));
        }
        let v = match self.chart_of(n, i, t, &rows) {
            Ok(Made::Chart(c)) => View::new(id, Part::Chart(c)),
            Ok(Made::Spec(spec)) => self.pictured(n, &id, spec, tall(t).unwrap_or(PICTURE), i),
            Err(why) => {
                self.fault(n, why.clone());
                return Some(self.wrong(&id, &why, i));
            }
        };
        let aloud = self.aloud(n, i, &rows);
        Some(self.framed_chart(n, i, t, v, aloud))
    }

    /// A ` ```vega-lite ` spec under `chart`.
    pub fn vega(&mut self, n: &Rc<Node>, i: &In, t: &Tokens) -> Option<View> {
        let id = self.id(n, i);
        let Some(source) = n.fence.as_ref().map(|f| f.source.clone()) else {
            self.fault(n, "the chart has no spec: put a ```vega-lite block under it");
            return None;
        };
        let rows = n.bind.is_some().then(|| self.ui.store.rows(n).into_iter().map(|(_, r)| r).collect::<Vec<_>>());
        let zone = self.ui.store.zone.clone();
        let (v, title, sub) = match chart::read(&source, rows.as_deref(), &zone) {
            Ok(Read::Chart(m)) => {
                let m = *m;
                let mut chart = m.chart;
                if let (Some(h), Some(shown)) = (tall(t), shown_mut(&mut chart)) {
                    shown.height = Some(h);
                }
                (View::new(id, Part::Chart(chart)), m.title, m.subtitle)
            }
            Ok(Read::Picture { spec, .. }) => {
                let h = tall(t).or_else(|| spec.get("height").and_then(Value::as_f64).map(|h| h as f32)).unwrap_or(PICTURE);
                (self.pictured(n, &id, spec, h, i), String::new(), String::new())
            }
            Err(f) if f.message == chart::NO_ROWS => {
                self.fault_later(n, f.message);
                return Some(self.chartless(n, i, t, "No data yet"));
            }
            Err(f) => {
                self.fault_at(n, f.line, f.message.clone());
                return Some(self.wrong(&id, &f.message, i));
            }
        };
        let label = self.name(n, i);
        let label = if label.is_empty() { if title.is_empty() { "Chart".into() } else { title.clone() } } else { label };
        if n.text.is_some() || (title.is_empty() && sub.is_empty()) {
            return Some(self.framed_chart(n, i, t, v, label));
        }
        Some(self.under_heading(n, i, t, v, (&title, &sub), label))
    }

    // ---------------------------------------------------------------- what's round it

    /// A chart in its cell: its `label` over it when it has words of its own, said as `aloud`.
    fn framed_chart(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, v: View, aloud: String) -> View {
        let title = if n.kind == "sparkline" { String::new() } else { self.label(n, i) };
        let sub = if title.is_empty() { String::new() } else { self.second(n, i) };
        self.under_heading(n, i, t, v, (&title, &sub), aloud)
    }

    fn under_heading(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, v: View, (title, sub): (&str, &str), aloud: String) -> View {
        let s = self.sizes();
        let mut v = v.said(|s| (s.role, s.label) = (Some(Role::Image), aloud));
        if let (Part::Chart(Chart::Spark { .. }), Some(h)) = (&v.part, tall(t)) {
            v.style.h = Some(Len::Pt(h));
        }
        self.pressable(n, i, &mut v);
        let y = if n.kind == "sparkline" { 0. } else if self.phone() { 12. } else { 8. };
        if title.is_empty() && sub.is_empty() {
            return self.inset(i, v, y);
        }
        let id = v.id.clone();
        let look = self.look();
        let mut kids = vec![];
        for (part, words, t, ink) in [("title", title, Type { weight: 600, ..s.body }, None), ("sub", sub, s.small, Some(look.ink2.as_str()))] {
            if !words.is_empty() {
                kids.push(self.words(format!("{id}.{part}"), words, t, ink).said(|s| s.hidden = true));
            }
        }
        v.style.margin[0] = 6.;
        kids.push(v);
        self.inset(i, View::down(format!("{id}.whole"), 0., kids), y)
    }

    /// Room for a chart with nothing to draw yet, and why.
    fn chartless(&mut self, n: &Rc<Node>, i: &In, t: &Tokens, words: &str) -> View {
        let s = self.sizes();
        let id = self.id(n, i);
        let label = self.name(n, i);
        let aloud = format!("{}: no data", if label.is_empty() { called(&n.kind).into() } else { label });
        let look = self.look();
        let v = if words.is_empty() {
            View::down(id, 0., vec![]).style(|st| st.h = Some(Len::Pt(tall(t).unwrap_or(24.))))
        } else {
            self.words(id, words, s.small, Some(&look.ink2))
        };
        self.under_heading(n, i, t, v, (&self.label(n, i), ""), aloud)
    }

    /// What only Vega draws, once the core has: its room till then.
    fn pictured(&mut self, n: &Rc<Node>, id: &str, spec: Value, h: f32, i: &In) -> View {
        self.hand(id, {
            let id = id.to_string();
            move |ui, e| {
                if let Event::Size { x, y, w, h } = e {
                    ui.boxed(&id, [*x, *y, *w, *h]);
                    // Its picture is asked for at the width it has.
                    ui.touch();
                }
            }
        });
        let plot = self.ui.plot(id);
        let (drawn, wrong) = plot.map(|p| (p.chart.clone(), p.wrong.clone())).unwrap_or_default();
        self.out.pictures.push(Picture { id: id.into(), node: n.clone(), spec, h });
        let mut v = match drawn {
            Some(c) => View::new(id, Part::Chart(c)),
            None if wrong.is_empty() => View::down(id, 0., vec![]).style(|s| s.min_h = Some(Len::Pt(h))),
            None => View::down(id, 0., vec![self.wrong(id, &wrong, &i.boxed())]),
        };
        v.on.size = true;
        v
    }

    /// What a screen reader is told of a chart: what it is, of what, and how many points it has.
    fn aloud(&self, n: &Node, i: &In, rows: &Rows) -> String {
        let label = [self.said(n, "label", i), self.label(n, i)].into_iter().find(|s| !s.trim().is_empty());
        let mut out = label.map(|l| format!("{l}: ")).unwrap_or_default();
        out += called(&n.kind);
        let mut names: Vec<String> = vec![];
        if let Some(f) = &rows.color {
            for v in rows.all.iter().filter_map(|r| r.get(f)) {
                let v = text(v).into_owned();
                if !v.is_empty() && !names.contains(&v) {
                    names.push(v);
                }
            }
        }
        let count = if rows.wide {
            let of = if !names.is_empty() { names.join(", ") } else if !rows.lone.is_empty() { rows.lone.clone() } else { "values".into() };
            out += &format!(" of {of}");
            rows.all.len() / names.len().max(1)
        } else {
            if let Some(y) = &rows.y {
                out += &format!(" of {y}");
            }
            if let Some(x) = &rows.x {
                out += &format!(" by {x}");
            }
            rows.all.len()
        };
        if let Some(limit) = self.num(n, "limit", i) {
            let shown = self.shown_by(n, i);
            out += &format!(", limit {}{}{}", shown.prefix, self.ui.store.shown(&jot_runtime::value::num(limit), &shown.fmt), shown.suffix);
        }
        out + &format!(", {count} point{}", if count == 1 { "" } else { "s" })
    }

    // ---------------------------------------------------------------- its rows

    fn charted(&self, n: &Rc<Node>, i: &In) -> Rows {
        if !wide(n) {
            // `limit:` is a line across it, not where its rows are cut.
            let mut whole = (**n).clone();
            whole.props.remove("limit");
            let all = self.ui.store.rows(&whole).into_iter().map(|(_, r)| match r {
                Value::Object(o) => o,
                _ => Obj::new(),
            });
            let mut rows = Rows { all: all.collect(), x: field(n, "x"), y: field(n, "y").or_else(|| field(n, "value")), color: field(n, "color").or_else(|| field(n, "series")), ..Rows::default() };
            // `color:danger` is its color, when no row has a field of that name.
            if rows.color.as_deref().is_some_and(|c| !rows.has(c) && Tone::of(c).is_some()) {
                rows.color = None;
            }
            return rows;
        }
        let labels = list(&self.prop(n, "labels", i));
        let all = series(&self.prop(n, "series", i));
        let (x, y) = (field(n, "x").unwrap_or_else(|| "label".into()), field(n, "y").unwrap_or_else(|| "value".into()));
        let long = all.iter().map(|s| s.1.len()).chain(labels.as_ref().map(Vec::len)).max().unwrap_or(0);
        let mut rows = Rows { wide: true, long, counted: labels.is_none(), ..Rows::default() };
        for (name, values) in &all {
            for k in 0..long {
                let v = values.get(k).and_then(number).map_or(Value::Null, jot_runtime::value::num);
                let label = labels.as_ref().and_then(|l| l.get(k)).cloned().unwrap_or_else(|| json!(k + 1));
                rows.all.push(Obj::from_iter([(x.clone(), label), (y.clone(), v), ("series".to_string(), Value::String(name.clone()))]));
            }
        }
        if let [(name, _)] = all.as_slice() {
            rows.lone = Some(name).filter(|n| !n.starts_with("Series ")).cloned().unwrap_or_default();
        }
        (rows.x, rows.y, rows.color) = (Some(x), Some(y), (all.len() > 1).then(|| "series".into()));
        rows
    }

    /// How its figures read, and what's marked on it.
    fn shown_by(&self, n: &Node, i: &In) -> Shown {
        let fmt = self.said(n, "fmt", i);
        Shown {
            prefix: self.said(n, "prefix", i),
            suffix: self.said(n, "suffix", i),
            fmt: fmt.split(',').next().unwrap_or_default().trim().into(),
            max: self.num(n, "max", i),
            limit: self.num(n, "limit", i),
            figures: n.options.iter().any(|o| o == "labels"),
            ..Shown::default()
        }
    }

    /// The one color it's drawn in, when its line says one.
    fn inked(&self, n: &Node, t: &Tokens, rows: &Rows) -> Option<String> {
        let word = field(n, "color").filter(|c| rows.wide || !rows.has(c)).and_then(|c| Tone::of(&c));
        word.or_else(|| t.tone()).map(|t| t.lamp(&self.look))
    }

    // ---------------------------------------------------------------- each kind

    /// The chart its rows make, or what its line has to say first.
    fn chart_of(&self, n: &Node, i: &In, t: &Tokens, rows: &Rows) -> Result<Made, String> {
        let zone = &self.ui.store.zone;
        let kind = n.kind.as_str();
        let shown = Shown { height: tall(t), ..self.shown_by(n, i) };
        let ink = self.inked(n, t, rows);
        let x = rows.x.clone();
        match kind {
            "donut" => {
                let of = field(n, "theta").or_else(|| rows.y.clone());
                let by = rows.color.clone().or(x).or_else(|| field(n, "label"));
                rows.lacks(kind, "theta", of.as_deref())?;
                rows.lacks(kind, "color", by.as_deref())?;
                let (Some(of), Some(by)) = (of, by) else { return Err("donut: name the value and the category, like `donut @rows theta:value color:label`".into()) };
                let mut slices: Vec<Slice> = vec![];
                for r in &rows.all {
                    let (label, Some(value)) = (r.get(&by).map(|v| text(v).into_owned()).unwrap_or_default(), figure(r, &of)) else { continue };
                    match slices.iter_mut().find(|s| s.label == label) {
                        Some(s) => s.value += value,
                        None => slices.push(Slice { label, value }),
                    }
                }
                Ok(Made::Chart(Chart::Donut { slices, shown }))
            }
            "histogram" => {
                let of = if rows.wide { rows.y.clone() } else { x.or_else(|| rows.y.clone()) };
                rows.lacks(kind, "x", of.as_deref())?;
                let Some(of) = of else { return Err("histogram: name the field, like `histogram @rows x:total bins:20`".into()) };
                let bins = self.num(n, "bins", i).map(|b| b.round().max(1.) as u32);
                Ok(Made::Chart(Chart::Histogram { values: rows.all.iter().filter_map(|r| figure(r, &of)).collect(), bins, shown }))
            }
            "sparkline" => {
                let of = rows.y.clone().or_else(|| rows.first(|f| rows.kind(f, zone) == Kind::Figure));
                rows.lacks(kind, "y", of.as_deref())?;
                rows.lacks(kind, "x", x.as_deref())?;
                let Some(of) = of else { return Err("sparkline: name the value, like `sparkline @rows y:v`".into()) };
                let mut all: Vec<&Obj> = rows.all.iter().collect();
                if let Some(x) = x.filter(|x| rows.kind(x, zone) != Kind::Name) {
                    let at = |r: &Obj| r.get(&x).and_then(|v| moment(v, zone).map(|m| m.0).or_else(|| number(v))).unwrap_or(f64::MAX);
                    all.sort_by(|a, b| at(a).total_cmp(&at(b)));
                }
                Ok(Made::Chart(Chart::Spark { values: all.into_iter().map(|r| figure(r, &of)).collect(), ink, filled: n.options.iter().any(|o| o == "area" || o == "fill") }))
            }
            "heatmap" => {
                let on = x.or_else(|| rows.first(|f| rows.kind(f, zone) == Kind::Moment));
                let of = rows.y.clone().or_else(|| rows.first(|f| rows.kind(f, zone) == Kind::Figure));
                rows.lacks(kind, "x", on.as_deref())?;
                rows.lacks(kind, "y", of.as_deref())?;
                let (Some(on), Some(of)) = (on, of) else { return Err("heatmap: name the date and the value, like `heatmap @days x:date y:count`".into()) };
                let mut days: Vec<Day> = vec![];
                for r in &rows.all {
                    let (Some((_, day)), Some(value)) = (r.get(&on).and_then(|v| moment(v, zone)), figure(r, &of)) else { continue };
                    let date = day.to_string();
                    match days.iter_mut().rev().find(|d| d.date == date) {
                        Some(d) => d.value += value,
                        None => days.push(Day { date, value }),
                    }
                }
                let steps = ink.map(|c| crate::color::steps(&c, &self.look)).unwrap_or_default();
                Ok(Made::Chart(Chart::Days { days, steps, shown }))
            }
            _ => self.cartesian(n, i, rows, ink, shown),
        }
    }

    /// Bars, lines and areas: a series each over the same places.
    fn cartesian(&self, n: &Node, i: &In, rows: &Rows, ink: Option<String>, mut shown: Shown) -> Result<Made, String> {
        let zone = &self.ui.store.zone;
        let kind = n.kind.as_str();
        let (x, y) = (rows.x.clone(), rows.y.clone());
        let x = x.or_else(|| rows.first(|f| Some(f) != y.as_deref() && rows.kind(f, zone) != Kind::Figure)).or_else(|| rows.first(|f| Some(f) != y.as_deref()));
        let y = y.or_else(|| rows.first(|f| Some(f) != x.as_deref() && rows.kind(f, zone) == Kind::Figure));
        let size = field(n, "size").filter(|_| kind == "scatter");
        for (what, f) in [("x", &x), ("y", &y), ("color", &rows.color), ("size", &size)] {
            rows.lacks(kind, what, f.as_deref())?;
        }
        let (Some(x), Some(y)) = (x, y) else { return Err(format!("{kind}: name the fields, like `{kind} @rows x:month y:sales`")) };
        let how = if rows.counted { Kind::Name } else { rows.kind(&x, zone) };
        let lit = self.prop(n, "highlight", i);
        let lit = (!blank(&lit)).then(|| text(&lit).into_owned());
        if kind == "scatter" {
            return Ok(if how == Kind::Figure { Made::Chart(points(rows, &x, &y, size, lit, shown)) } else { Made::Spec(scattered(rows, &x, &y, size, how)) });
        }
        let bars = kind == "bars";
        let stacked = n.options.iter().any(|o| o == "stack") && rows.color.is_some();

        // Its places in the order the rows have them; a line's by when or where they are.
        let place = |k: usize, r: &Obj| {
            let raw = r.get(&x).cloned().unwrap_or_default();
            let at = match how {
                Kind::Figure => number(&raw),
                Kind::Moment => moment(&raw, zone).map(|m| m.0),
                Kind::Name => None,
            };
            let key = match moment(&raw, zone).filter(|_| bars && how == Kind::Moment) {
                _ if rows.long > 0 => (k % rows.long).to_string(),
                Some((_, day)) => day.to_string(),
                None => raw.to_string(),
            };
            Along { key, raw, at }
        };
        let mut spots: Vec<Along> = vec![];
        for (k, r) in rows.all.iter().enumerate() {
            let p = place(k, r);
            if !spots.iter().any(|s| s.key == p.key) {
                spots.push(p);
            }
        }
        let scaled = !bars && how != Kind::Name;
        if scaled {
            spots.retain(|s| s.at.is_some());
            spots.sort_by(|a, b| a.at.unwrap_or(0.).total_cmp(&b.at.unwrap_or(0.)));
        }
        let of: HashMap<&str, usize> = spots.iter().enumerate().map(|(k, s)| (s.key.as_str(), k)).collect();

        let mut all: Vec<Series> = vec![];
        for (k, r) in rows.all.iter().enumerate() {
            let name = rows.color.as_ref().map_or_else(|| rows.lone.clone(), |f| r.get(f).map(|v| text(v).into_owned()).unwrap_or_default());
            let s = all.iter().position(|s| s.name == name).unwrap_or_else(|| {
                all.push(Series { name, values: vec![None; spots.len()], ink: None });
                all.len() - 1
            });
            let Some(at) = of.get(place(k, r).key.as_str()) else { continue };
            let held = &mut all[s].values[*at];
            // Two rows in one place: bars are as tall as both, a line is where the last of them is.
            *held = match (*held, figure(r, &y)) {
                (Some(a), Some(b)) if bars || stacked => Some(a + b),
                (held, v) => v.or(held),
            };
        }
        if let [one] = all.as_mut_slice() {
            one.ink = ink;
        }

        // `ticks:` are the figures its scale is marked at, or the words under its places.
        let ticks = list(&self.prop(n, "ticks", i)).unwrap_or_default();
        let marks: Vec<f64> = ticks.iter().filter_map(Value::as_f64).collect();
        let sum = |k: usize| all.iter().filter_map(|s| s.values[k]).filter(|v| *v > 0.).sum::<f64>();
        let top = if stacked { (0..spots.len()).map(sum).fold(f64::MIN, f64::max) } else { all.iter().flat_map(|s| s.values.iter().flatten()).copied().fold(f64::MIN, f64::max) };
        let highest = marks.iter().copied().fold(f64::MIN, f64::max);
        if shown.max.is_none() && highest > top {
            shown.max = Some(highest);
        }
        shown.marks = marks.clone();
        shown.lit = lit.and_then(|v| spots.iter().position(|s| text(&s.raw) == v));
        let words = (!ticks.is_empty() && marks.is_empty()).then(|| ticks.iter().map(|t| text(t).into_owned()).collect::<Vec<_>>());
        let labels = spoken(&spots, how, zone);
        Ok(Made::Chart(if bars {
            let labels = match words {
                Some(words) => (0..labels.len()).map(|k| words.get(k).cloned().unwrap_or_default()).collect(),
                None => labels,
            };
            let horizontal = n.options.iter().any(|o| o == "horizontal") || self.on(n, "horizontal", i);
            Chart::Bars { labels, series: all, stacked, horizontal, shown }
        } else {
            let at = if scaled { spots.iter().filter_map(|s| s.at).collect() } else { vec![] };
            let filled = kind == "area";
            Chart::Lines { labels, at, ticks: words, series: all, filled, stacked: stacked && filled, shown }
        }))
    }
}

/// A row's figure for a chart: a flag isn't one.
fn figure(r: &Obj, f: &str) -> Option<f64> {
    r.get(f).filter(|v| !v.is_boolean()).and_then(number)
}

/// Points by two figures, each as big as its share of the largest.
fn points(rows: &Rows, x: &str, y: &str, size: Option<String>, lit: Option<String>, mut shown: Shown) -> Chart {
    let sized = |r: &Obj| size.as_ref().and_then(|f| figure(r, f)).unwrap_or(0.).max(0.);
    let largest = rows.all.iter().map(sized).fold(0., f64::max);
    let mut all: Vec<Points> = vec![];
    for r in &rows.all {
        let (Some(at), Some(v)) = (figure(r, x), figure(r, y)) else { continue };
        let name = rows.color.as_ref().and_then(|f| r.get(f)).map(|v| text(v).into_owned()).unwrap_or_default();
        let k = all.iter().position(|s| s.name == name).unwrap_or_else(|| {
            all.push(Points { name, points: vec![] });
            all.len() - 1
        });
        if k == 0 && shown.lit.is_none() && lit.as_deref().is_some_and(|l| r.get(x).is_some_and(|v| text(v) == l)) {
            shown.lit = Some(all[0].points.len());
        }
        // Never too small to see.
        let share = if largest > 0. { sized(r) / largest * 8.5 + 0.5 } else { 1. };
        all[k].points.push((at, v, share as f32));
    }
    Chart::Points { series: all, x_label: titled(x), y_label: titled(y), shown }
}

/// Points over days or names, which the house's parts have no axis for: a spec for the core to draw.
fn scattered(rows: &Rows, x: &str, y: &str, size: Option<String>, how: Kind) -> Value {
    let kind = if how == Kind::Moment { "temporal" } else { "nominal" };
    let mut on = json!({
        "x": { "field": x, "type": kind, "title": null, "sort": null },
        "y": { "field": y, "type": "quantitative", "title": titled(y), "scale": { "zero": false } },
    });
    if let Some(f) = &rows.color {
        on["color"] = json!({ "field": f, "type": "nominal", "sort": null, "legend": { "orient": "top", "title": null, "direction": "horizontal" } });
    }
    if let Some(f) = size {
        on["size"] = json!({ "field": f, "type": "quantitative", "legend": null });
    }
    json!({ "data": { "values": rows.all }, "mark": { "type": "point", "filled": true }, "encoding": on })
}

/// What each place along it is called: a day as short as it can be said.
fn spoken(spots: &[Along], how: Kind, zone: &TimeZone) -> Vec<String> {
    let raw: Vec<&Value> = spots.iter().map(|s| &s.raw).collect();
    let span = spots.iter().filter_map(|s| s.at).fold((f64::MAX, f64::MIN), |(a, b), v| (a.min(v), b.max(v)));
    let form = if months(&raw) {
        "%b %Y"
    } else if span.1 - span.0 < 2. * DAY && raw.iter().any(|v| v.as_str().is_some_and(|s| s.len() > 10)) {
        "%-I:%M %p"
    } else {
        "%b %-d"
    };
    spots
        .iter()
        .map(|s| match (how, s.at) {
            (Kind::Moment, Some(at)) => jiff::Timestamp::from_millisecond(at as i64).map(|t| t.to_zoned(zone.clone()).strftime(form).to_string()).unwrap_or_default(),
            (Kind::Figure, Some(at)) if at.fract() != 0. => plain(&s.raw),
            _ => text(&s.raw).into_owned(),
        })
        .collect()
}

/// `h:` in points.
fn tall(t: &Tokens) -> Option<f32> {
    match t.len("h") {
        Some(Len::Pt(h)) if h > 0. => Some(h),
        _ => None,
    }
}

fn shown_mut(c: &mut Chart) -> Option<&mut Shown> {
    match c {
        Chart::Bars { shown, .. } | Chart::Lines { shown, .. } | Chart::Donut { shown, .. } | Chart::Points { shown, .. } | Chart::Histogram { shown, .. } | Chart::Days { shown, .. } => Some(shown),
        Chart::Spark { .. } | Chart::Svg { .. } => None,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::event::Effect;
    use crate::made::{Made, find};

    fn chart(m: &mut Made) -> Chart {
        let v = m.view();
        match find(&v, &|v| matches!(v.part, Part::Chart(_))).map(|v| v.part.clone()) {
            Some(Part::Chart(c)) => c,
            _ => panic!("no chart, {:?}\n{}", m.faults(), m.outline()),
        }
    }

    fn sales() -> Value {
        json!({ "sales": [{ "month": "Jan", "kind": "a", "total": 3 }, { "month": "Jan", "kind": "b", "total": 1 }, { "month": "Feb", "kind": "a", "total": 5 }] })
    }

    #[test]
    fn rows_by_the_fields_they_name() {
        let mut m = Made::with("bars @sales x:month y:total color:kind stack h:[120px]\n", sales());
        let Chart::Bars { labels, series, stacked, horizontal, shown } = chart(&mut m) else { panic!() };
        assert_eq!((labels, stacked, horizontal, shown.height), (vec!["Jan".to_string(), "Feb".into()], true, false, Some(120.)));
        assert_eq!(series.iter().map(|s| (s.name.as_str(), s.values.clone())).collect::<Vec<_>>(), vec![("a", vec![Some(3.), Some(5.)]), ("b", vec![Some(1.), None])]);
        assert!(m.at("n1").style.h.is_none() && m.at("n1").said.label.starts_with("Bar chart"));
    }

    #[test]
    fn lists_side_by_side() {
        let mut m = Made::with("bars labels:@days series:@series suffix:\" g\"\n", json!({ "days": ["Mon", "Tue"], "series": [{ "name": "PLA", "values": [4, null] }, { "name": "PETG", "values": [1, 2] }] }));
        let Chart::Bars { labels, series, shown, .. } = chart(&mut m) else { panic!() };
        assert_eq!((labels.len(), series[0].values.clone(), series[1].name.as_str(), shown.suffix.as_str()), (2, vec![Some(4.), None], "PETG", " g"));
    }

    #[test]
    fn days_sit_where_they_were() {
        let mut m = Made::with("lines @w x:day y:kg\n", json!({ "w": [{ "day": "2026-12-05", "kg": 70 }, { "day": "2026-12-01", "kg": 72 }, { "day": "2026-12-02", "kg": 71 }] }));
        let Chart::Lines { labels, at, series, filled, .. } = chart(&mut m) else { panic!() };
        assert_eq!((labels.len(), filled, series[0].values.clone()), (3, false, vec![Some(72.), Some(71.), Some(70.)]));
        // Three days between the last two, one between the first.
        assert!((at[2] - at[1]) / (at[1] - at[0]) > 2.9, "{at:?}");
    }

    #[test]
    fn parts_of_a_whole_and_a_line_with_no_axes() {
        let mut m = Made::with("donut @sales x:month y:total prefix:$\n", json!({ "sales": [{ "month": "Jan", "total": 3 }, { "month": "Feb", "total": 5 }] }));
        let Chart::Donut { slices, shown } = chart(&mut m) else { panic!() };
        assert_eq!((slices.len(), slices[1].value, shown.prefix.as_str()), (2, 5., "$"));
        let mut m = Made::with("sparkline @v y:n h:[24px]\n", json!({ "v": [{ "n": 1 }, { "n": 4 }, { "n": 2 }] }));
        assert!(matches!(chart(&mut m), Chart::Spark { values, .. } if values.len() == 3));
        assert!(matches!(chart(&mut Made::of("sparkline series:[1,4,2]\n")), Chart::Spark { values, .. } if values.len() == 3));
    }

    #[test]
    fn a_scale_is_marked_where_it_says() {
        let mut m = Made::with("bars @sales x:month y:total ticks:[0,4,8]\n", sales());
        let Chart::Bars { shown, .. } = chart(&mut m) else { panic!() };
        assert_eq!((shown.marks, shown.max), (vec![0., 4., 8.], Some(8.)));
        let Chart::Bars { shown, .. } = chart(&mut Made::with("bars @sales x:month y:total\n", sales())) else { panic!() };
        assert!(shown.marks.is_empty(), "else the house's own round steps");
    }

    #[test]
    fn days_go_up_in_steps_of_their_color() {
        let days = json!({ "runs": [{ "day": "2026-12-01", "km": 4 }, { "day": "2026-12-02", "km": 9 }] });
        let Chart::Days { steps, .. } = chart(&mut Made::with("heatmap @runs x:day y:km tone:danger\n", days.clone())) else { panic!() };
        assert_eq!((steps.len(), steps[4].clone()), (5, crate::color::Tone::Danger.ink(&crate::env::Look::default())));
        let Chart::Days { steps, .. } = chart(&mut Made::with("heatmap @runs x:day y:km\n", days)) else { panic!() };
        assert!(steps.is_empty(), "the house's own green");
    }

    #[test]
    fn a_chart_with_nothing_in_it_says_so() {
        let mut m = Made::with("bars \"Sales\" @sales x:month y:total\n", json!({ "sales": [] }));
        assert!(m.words().contains("No data yet") && m.words().contains("Sales"), "{}", m.words());
        assert!(m.faults().is_empty());
        let mut m = Made::with("bars @sales x:month y:totl\n", sales());
        assert_eq!((m.faults().len(), m.faults()[0].contains("totl")), (1, true), "{:?}", m.faults());
        assert!(m.words().contains("totl"));
    }

    const SPEC: &str = "chart @sales h:[160px]\n  ```vega-lite\n  {\"mark\":\"bar\",\"encoding\":{\"x\":{\"field\":\"month\",\"type\":\"nominal\",\"sort\":null},\"y\":{\"field\":\"total\",\"type\":\"quantitative\",\"aggregate\":\"sum\"}}}\n  ```\n";

    #[test]
    fn a_spec_the_house_can_draw_is_the_houses() {
        let mut m = Made::with(SPEC, sales());
        let Chart::Bars { series, .. } = chart(&mut m) else { panic!() };
        assert_eq!(series[0].values, vec![Some(4.), Some(5.)]);
    }

    #[test]
    fn one_it_cant_is_asked_for_at_its_box() {
        let mut m = Made::with(&SPEC.replace("\"bar\"", "\"boxplot\"").replace(",\"aggregate\":\"sum\"", ""), sales());
        assert!(m.at("n1").on.size && m.at("n1").style.min_h == Some(Len::Pt(160.)), "{}", m.outline());
        assert!(m.asked.iter().all(|e| !matches!(e, Effect::Plot { .. })));
        m.send("n1", Event::Size { x: 0., y: 0., w: 380., h: 160. });
        let plots = |m: &Made| m.asked.iter().filter_map(|e| if let Effect::Plot { w, h, .. } = e { Some((*w, *h)) } else { None }).collect::<Vec<_>>();
        assert_eq!(plots(&m), vec![(380., 160.)]);
        m.answer(Ok(json!({ "svg": "<svg/>", "w": 380, "h": 160 })));
        assert!(matches!(chart(&mut m), Chart::Svg { w, .. } if w == 380.));
    }
}
