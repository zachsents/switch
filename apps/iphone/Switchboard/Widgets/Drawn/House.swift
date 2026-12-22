import SwiftUI

// The house's parts and charts from the engine's tree, on the same drawings today's widgets use.

/// Pair, Row, Pick, Tick, Entry, Diff, Gallery and Meter.
struct JotHouse: View {
  let node: JotNode
  let own: Jot.Own
  @Environment(\.jot) private var widget

  var body: some View {
    switch own.part {
    case .pair(let pair): FieldView(label: pair.label, value: pair.value, alert: pair.alert)
    case .row(let row):
      RowHeld(
        line: RowLine(
          label: row.label, mark: row.mark, detail: row.detail, note: row.note, alert: row.alert, values: row.values, progress: row.progress,
          ends: row.ends),
        url: row.href, least: row.least * SIS.scale, empty: node.kids.isEmpty
      ) { ForEach(node.kids) { JotKids([$0]) } }
    case .pick(let pick): JotPick(pick: pick) { widget?.send(node.id, .commit(.object($0.mapValues(JSON.string)))) }
    case .tick(let tick):
      TickLine(label: tick.label, detail: tick.error.isEmpty ? tick.detail : tick.error, done: tick.done, pending: tick.busy) {
        widget?.send(node.id, .press())
      }
    case .entry(let entry): JotEntry(entry: entry) { widget?.send(node.id, .commit(.string($0))) }
    case .diff(let diff):
      DiffLink(title: diff.title, added: diff.added.map { Int($0) }, removed: diff.removed.map { Int($0) }) {
        DiffData(
          .object([
            "title": .string(diff.title), "before": .string(diff.before), "after": .string(diff.after), "added": JSON(diff.added),
            "removed": JSON(diff.removed), "prose": .bool(diff.prose), "rows": diff.rows,
          ]))
      }
    case .gallery(let gallery): JotGallery(node: node, gallery: gallery)
    case .meter(let meter):
      MeterLine(
        label: meter.label, share: meter.fill, figure: meter.figure, unit: meter.unit, cells: meter.cells, alert: meter.alert,
        ink: JotInk.color(meter.ink), waiting: meter.waiting)
    default: EmptyView()
    }
  }
}

/// A Pick, its choices open until what was set is taken.
private struct JotPick: View {
  let pick: Jot.Pick
  let set: ([String: String]) -> Void
  @State private var open = false

  var body: some View {
    let bare = { (hex: String?) in String((hex ?? "").drop { $0 == "#" }) }
    let key = PickKey(
      label: pick.label, swatch: bare(pick.swatch), title: pick.title, strong: pick.strong, press: pick.press,
      groups: pick.groups.map { group in
        PickChoices(
          key: group.key, label: group.label,
          choices: group.choices.map { .init(value: $0.value, label: $0.label, color: $0.swatch.map(bare), off: $0.off) }, swatches: group.swatches,
          custom: group.custom, now: group.now)
      }, pending: pick.busy, error: pick.error.isEmpty ? nil : pick.error, centered: true, open: $open
    ) { if !pick.busy { set($0) } }
    Group {
      if pick.groups.isEmpty, pick.press {
        Button { if !pick.busy { set([:]) } } label: { key }.buttonStyle(Lit()).accessibilityLabel("\(pick.title) \(pick.label)")
      } else {
        key
      }
    }
    .onChange(of: pick.busy) { was, now in if was, !now, pick.error.isEmpty { open = false } }
  }
}

/// An Entry, its words kept until they're taken.
private struct JotEntry: View {
  let entry: Jot.Entry
  let add: (String) -> Void
  @State private var text = ""

  var body: some View {
    EntryLine(placeholder: entry.placeholder, text: $text, pending: entry.busy, error: entry.error.isEmpty ? nil : entry.error) {
      let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !words.isEmpty { add(words) }
    }
    .onChange(of: entry.seq) { text = "" }
  }
}

/// A Gallery: its pictures open full screen together, anything else in it is drawn as it is.
private struct JotGallery: View {
  let node: JotNode
  let gallery: Jot.Gallery
  @Environment(\.jot) private var widget
  /// Pictures written in the widget itself, as files: what Quick Look opens.
  @State private var files: [String: String] = [:]

  var body: some View {
    let items = node.kids.map { kid -> GalleryItem in
      guard case .image(let image) = kid.own.part else { return GalleryItem(part: AnyView(JotKids([kid]))) }
      // One that's turned is drawn so: its file isn't.
      if image.turn != Jot.Turn() { return GalleryItem(part: AnyView(JotImage(node: kid, image: image, boxed: false))) }
      let link = JotPictures.drawn(image.src) ? files[image.src] : image.src
      // One still to be written: what holds its place is its own drawing.
      guard let link else { return GalleryItem(part: AnyView(JotImage(node: kid, image: image, boxed: false))) }
      return GalleryItem(picture: Picture(link: link, alt: image.alt))
    }
    if !items.isEmpty {
      Gallery(
        items: items, slider: gallery.slider, cell: true, shape: gallery.ratio.flatMap { $0 > 0 ? $0 : nil }, start: gallery.slider ? gallery.index : nil,
        moved: { if $0 != gallery.index { widget?.send(node.id, .change(.number(Double($0)))) } }
      )
      .task(id: node.kids.count) {
        for kid in node.kids {
          if case .image(let image) = kid.own.part, JotPictures.drawn(image.src), files[image.src] == nil, let file = await JotPictures.file(image.src) {
            files[image.src] = file.absoluteString
          }
        }
      }
    }
  }
}

/// A chart, drawn by the house's.
struct JotChart: View {
  let chart: Jot.Chart

  var body: some View {
    switch chart {
    case .bars(let labels, let series, let stacked, let horizontal, let shown):
      let drawn = Self.series(series, labels.count, sum: stacked)
      if !labels.isEmpty, ChartData.anyValue(drawn) {
        BarChartView(
          labels: labels, series: drawn, stacked: stacked, horizontal: horizontal, fig: Self.fig(shown), height: Self.height(shown), top: shown.max,
          limit: shown.limit, marks: shown.marks, lit: shown.lit, said: shown.said)
      }
    case .lines(let labels, let at, let ticks, let series, let filled, let stacked, let shown):
      let drawn = Self.series(series, labels.count, sum: stacked)
      if !labels.isEmpty, ChartData.anyValue(drawn) {
        TrendView(
          labels: labels, ticks: ticks?.count == labels.count ? ticks ?? labels : labels, series: drawn, area: filled, stacked: stacked,
          fig: Self.fig(shown), top: shown.max, limit: shown.limit, height: Self.height(shown), at: at.count == labels.count ? at : [], marks: shown.marks, lit: shown.lit,
          said: shown.said)
      }
    case .spark(let values, let ink, let filled):
      let present = values.compactMap(\.self)
      if !present.isEmpty { SparklineView(values: present, height: SIS.row, ink: JotInk.color(ink), filled: filled, breaks: Self.breaks(values)) }
    case .donut(let slices, let shown):
      let drawn = ChartData.slices(slices.map { ($0.label, $0.value) })
      if !drawn.isEmpty { DonutChartView(slices: drawn, fig: Self.fig(shown), lit: shown.lit) }
    case .points(let series, let x, let y, let shown):
      let drawn = series.prefix(ChartData.pointsCap).enumerated().map { i, s in
        ChartData.Points(
          name: s.name, color: ChartData.color(i),
          points: s.points.enumerated().compactMap { k, p in p.count < 2 ? nil : ChartData.Point(x: p[0], y: p[1], id: k, size: p.count > 2 ? p[2] : 1) },
          place: i)
      }
      if drawn.contains(where: { !$0.points.isEmpty }) {
        ScatterChartView(series: drawn, xLabel: x, yLabel: y, height: Self.height(shown), fig: Self.fig(shown), marks: shown.marks, lit: shown.lit)
      }
    case .histogram(let values, let bins, let shown):
      let drawn = HistogramView.bins(values, given: bins.flatMap { $0 > 0 ? $0 : nil })
      if !drawn.isEmpty { HistogramView(bins: drawn, fig: Self.fig(shown), height: Self.height(shown), marks: shown.marks) }
    case .days(let days, let steps, let shown):
      let drawn = Dictionary(days.compactMap { day in ChartData.dayOf(day.date).map { ($0, day.value) } }, uniquingKeysWith: { _, b in b })
      if !drawn.isEmpty { CalendarHeatmapView(days: drawn, fig: Self.fig(shown), steps: steps.compactMap { JotInk.color($0) }) }
    case .svg(let svg, let w, let h): SvgPicture(svg: svg, size: CGSize(width: w, height: h))
    }
  }

  private static func series(_ given: [Jot.Series], _ count: Int, sum: Bool) -> [ChartData.Series] {
    ChartData.series(given.map { (name: $0.name, values: $0.values, color: JotInk.color($0.ink)) }, count: count, sum: sum)
  }

  private static func fig(_ shown: Jot.Shown) -> Figures { Figures(prefix: shown.prefix, suffix: shown.suffix, fmt: shown.fmt) }
  private static func height(_ shown: Jot.Shown) -> CGFloat { shown.height.map { $0 * SIS.scale } ?? SIS.chart }

  /// Where the line breaks, among the values there are: a gap before each of these.
  private static func breaks(_ values: [Double?]) -> Set<Int> {
    var (breaks, present, gap) = (Set<Int>(), 0, false)
    for value in values {
      if value == nil {
        gap = present > 0
      } else {
        if gap { breaks.insert(present) }
        gap = false
        present += 1
      }
    }
    return breaks
  }
}
