import Foundation

/// What the widgets' engine and the app say to each other (apps/view's view.rs, event.rs, env.rs and
/// ui.rs, whose comments say what each means), as JSON over C: a view is its part's fields, `part`
/// naming it, and whatever is at its default is left out.
nonisolated enum Jot {
  // MARK: Reading

  struct Name: CodingKey {
    let stringValue: String
    var intValue: Int? { nil }
    init(_ name: String) { stringValue = name }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
  }

  /// An object's fields by name, each with what it is when it's left out.
  struct Fields {
    let box: KeyedDecodingContainer<Name>
    init(_ decoder: Decoder) throws { box = try decoder.container(keyedBy: Name.self) }
    func callAsFunction<T: Decodable>(_ name: String) throws -> T { try box.decode(T.self, forKey: named(name)) }
    func callAsFunction<T: Decodable>(_ name: String, _ other: T) throws -> T { try box.decodeIfPresent(T.self, forKey: named(name)) ?? other }
    func maybe<T: Decodable>(_ name: String) throws -> T? { try box.decodeIfPresent(T.self, forKey: named(name)) }

    #if DEBUG
      /// The fields asked for, by their path, while a test wants them.
      nonisolated(unsafe) static var asked: Set<String>?
    #endif

    private func named(_ name: String) -> Name {
      #if DEBUG
        if Self.asked != nil {
          Self.asked?.insert((box.codingPath.filter { $0.intValue == nil }.map(\.stringValue) + [name]).joined(separator: "."))
        }
      #endif
      return Name(name)
    }
  }

  // MARK: The tree

  struct View: Decodable {
    let id: String
    let own: Own
    let kids: [View]

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      id = try f("id")
      own = try Own(from: decoder)
      kids = try f("kids", [])
    }
  }

  /// A view without its kids: what draws it again when it changes.
  struct Own: Decodable, Equatable {
    var part: Part
    var style: Style
    var on: On
    var said: Said
    var tip: String?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      part = try Part(from: decoder)
      style = try f("style", Style())
      on = try f("on", On())
      said = try f("said", Said())
      tip = try f.maybe("tip")
    }

    init(part: Part) {
      self.part = part
      style = Style()
      on = On()
      said = Said()
    }
  }

  enum Part: Decodable, Equatable {
    case flow(Flow), grid(Grid), over, scroll(Scroll), rule(Rule)
    case text(Text), icon(Icon), mark(MarkPart), image(Image), swatch(Swatch), markdown(String), code(Code)
    case key(Key), toggle(Bool), check(Check), slider(Slider), segmented(Segmented), select(Select), field(Field), when(When), wheel(Wheel)
    case popup(Popup), menu(Menu), modal(Modal), toast(Toast), swipe(Swipe), pager(Pager)
    case feed(Feed), model(Model), video(Video), audio(Audio), canvas(Int), shader(String), html(String), widget(Widget)
    case pair(Pair), row(Row), pick(Pick), tick(Tick), entry(Entry), diff(Diff), gallery(Gallery), meter(Meter), chart(Chart)

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      let part: String = try f("part")
      switch part {
      case "flow": self = .flow(try Flow(from: decoder))
      case "grid": self = .grid(try Grid(from: decoder))
      case "over": self = .over
      case "scroll": self = .scroll(try Scroll(from: decoder))
      case "rule": self = .rule(try Rule(from: decoder))
      case "text": self = .text(try Text(from: decoder))
      case "icon": self = .icon(try Icon(from: decoder))
      case "mark": self = .mark(try MarkPart(from: decoder))
      case "image": self = .image(try Image(from: decoder))
      case "swatch": self = .swatch(try Swatch(from: decoder))
      case "markdown": self = .markdown(try f("md"))
      case "code": self = .code(try Code(from: decoder))
      case "key": self = .key(try Key(from: decoder))
      case "switch": self = .toggle(try f("value"))
      case "check": self = .check(try Check(from: decoder))
      case "slider": self = .slider(try Slider(from: decoder))
      case "segmented": self = .segmented(try Segmented(from: decoder))
      case "select": self = .select(try Select(from: decoder))
      case "field": self = .field(try Field(from: decoder))
      case "when": self = .when(try When(from: decoder))
      case "wheel": self = .wheel(try Wheel(from: decoder))
      case "popup": self = .popup(try Popup(from: decoder))
      case "menu": self = .menu(try Menu(from: decoder))
      case "modal": self = .modal(try Modal(from: decoder))
      case "toast": self = .toast(try Toast(from: decoder))
      case "swipe": self = .swipe(try Swipe(from: decoder))
      case "pager": self = .pager(try Pager(from: decoder))
      case "feed": self = .feed(try Feed(from: decoder))
      case "model": self = .model(try Model(from: decoder))
      case "video": self = .video(try Video(from: decoder))
      case "audio": self = .audio(try Audio(from: decoder))
      case "canvas": self = .canvas(try f("seq"))
      case "shader": self = .shader(try f("msl", ""))
      case "html": self = .html(try f("html"))
      case "widget": self = .widget(try Widget(from: decoder))
      case "pair": self = .pair(try Pair(from: decoder))
      case "row": self = .row(try Row(from: decoder))
      case "pick": self = .pick(try Pick(from: decoder))
      case "tick": self = .tick(try Tick(from: decoder))
      case "entry": self = .entry(try Entry(from: decoder))
      case "diff": self = .diff(try Diff(from: decoder))
      case "gallery": self = .gallery(try Gallery(from: decoder))
      case "meter": self = .meter(try Meter(from: decoder))
      case "chart": self = .chart(try Chart(from: decoder))
      default: throw DecodingError.dataCorruptedError(forKey: Name("part"), in: f.box, debugDescription: "No part called \(part)")
      }
    }
  }

  // MARK: Layout

  enum Dir: String, Decodable { case down, across }
  enum Axis: String, Decodable { case down, across, both }
  enum Align: String, Decodable { case stretch, start, center, end, baseline }
  enum Justify: String, Decodable { case start, center, end, between, around, evenly }
  enum Side: String, Decodable { case top, bottom, left, right }
  enum Weight: String, Decodable { case hair, section, strong }
  enum Fit: String, Decodable { case cover, contain, fill }

  struct Flow: Decodable, Equatable {
    var dir = Dir.down
    var gap: CGFloat = 0
    var lineGap: CGFloat = 0
    var align = Align.stretch
    var justify = Justify.start
    var wrap = false

    init(dir: Dir = .down, gap: CGFloat = 0, lineGap: CGFloat = 0, align: Align = .stretch, justify: Justify = .start, wrap: Bool = false) {
      (self.dir, self.gap, self.lineGap, self.align, self.justify, self.wrap) = (dir, gap, lineGap, align, justify, wrap)
    }

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      dir = try f("dir", .down)
      gap = try f("gap", 0)
      lineGap = try f("lineGap", 0)
      align = try f("align", .stretch)
      justify = try f("justify", .start)
      wrap = try f("wrap", false)
    }
  }

  struct Grid: Decodable, Equatable {
    let most: Int
    let least: CGFloat
    let gap: CGFloat
    let ruled: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      most = try f("most")
      least = try f("least", 0)
      gap = try f("gap", 0)
      ruled = try f("ruled", false)
    }
  }

  struct Scroll: Decodable, Equatable {
    let axis: Axis
    let stick: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      axis = try f("axis")
      stick = try f("stick", false)
    }
  }

  struct Rule: Decodable, Equatable {
    let weight: Weight
    let down: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      weight = try f("weight", .hair)
      down = try f("down", false)
    }
  }

  // MARK: Words and pictures

  enum Face: String, Decodable { case sans, mono, sign }
  enum TextAlign: String, Decodable { case start, center, end }

  struct Run: Decodable, Equatable, Hashable {
    var t: String
    var bold = false
    var italic = false
    var strike = false
    var mark = false
    var code = false
    var href: String?
    var ink: String?
    var size: CGFloat?
    var weight: Int?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      t = try f("t")
      bold = try f("bold", false)
      italic = try f("italic", false)
      strike = try f("strike", false)
      mark = try f("mark", false)
      code = try f("code", false)
      href = try f.maybe("href")
      ink = try f.maybe("ink")
      size = try f.maybe("size")
      weight = try f.maybe("weight")
    }
  }

  struct Text: Decodable, Equatable, Hashable {
    let runs: [Run]
    let size: CGFloat
    let line: CGFloat
    let weight: Int
    let ink: String?
    let face: Face
    let align: TextAlign
    let lines: Int
    let select: Bool

    var words: String { runs.map(\.t).joined() }

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      runs = try f("runs")
      size = try f("size")
      line = try f("line")
      weight = try f("weight")
      ink = try f.maybe("ink")
      face = try f("face", .sans)
      align = try f("align", .start)
      lines = try f("lines", 0)
      select = try f("select", false)
    }
  }

  struct Icon: Decodable, Equatable {
    let name: String
    let path: String
    let size: CGFloat
    let ink: String?
    let solid: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      name = try f("name")
      path = try f("path")
      size = try f("size")
      ink = try f.maybe("ink")
      solid = try f("solid", false)
    }
  }

  enum Mark: String, Decodable { case running, needs, stop, warn, done, spin, paused }

  struct MarkPart: Decodable, Equatable {
    let mark: Mark
    let size: CGFloat
  }

  struct Image: Decodable, Equatable {
    let src: String
    let fit: Fit
    let alt: String
    let turn: Turn

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      src = try f("src")
      fit = try f("fit")
      alt = try f("alt", "")
      turn = try f("turn", Turn())
    }
  }

  /// Clockwise by quarters, then mirrored across, then down.
  struct Turn: Decodable, Hashable {
    var by = 0
    var across = false
    var down = false

    init() {}

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      by = try f("by", 0)
      across = try f("across", false)
      down = try f("down", false)
    }
  }

  struct Swatch: Decodable, Equatable {
    let color: String?
    let size: CGFloat
    let chosen: Bool
    let square: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      color = try f.maybe("color")
      size = try f("size")
      chosen = try f("chosen", false)
      square = try f("square", false)
    }
  }

  struct Code: Decodable, Equatable {
    let code: String
    let lang: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      code = try f("code")
      lang = try f("lang", "")
    }
  }

  // MARK: Controls

  enum KeyLook: String, Decodable { case key, go, flat, danger, bare }
  enum KeySize: String, Decodable { case small, regular, large }

  struct Key: Decodable, Equatable {
    let look: KeyLook
    let size: KeySize
    let latched: Bool
    let busy: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      look = try f("look")
      size = try f("size", .regular)
      latched = try f("latched", false)
      busy = try f("busy", false)
    }
  }

  struct Check: Decodable, Equatable {
    let value: Bool
    let mixed: Bool
    let round: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      value = try f("value")
      mixed = try f("mixed", false)
      round = try f("round", false)
    }
  }

  struct Notch: Decodable, Equatable {
    let at: Double
    let words: String

    init(from decoder: Decoder) throws {
      var c = try decoder.unkeyedContainer()
      at = try c.decode(Double.self)
      words = try c.decode(String.self)
    }
  }

  struct Slider: Decodable, Equatable {
    let label: String
    let figure: String
    let min: Double
    let max: Double
    let step: Double?
    let value: Double
    let ticks: [Notch]

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label", "")
      figure = try f("figure", "")
      min = try f("min")
      max = try f("max")
      step = try f.maybe("step")
      value = try f("value")
      ticks = try f("ticks", [])
    }
  }

  /// A glyph before a choice's words: Jot's name for it and its strokes.
  struct Glyph: Decodable, Equatable, Hashable {
    let name: String
    let path: String

    init(from decoder: Decoder) throws {
      var c = try decoder.unkeyedContainer()
      name = try c.decode(String.self)
      path = try c.decode(String.self)
    }
  }

  struct Opt: Decodable, Equatable, Hashable {
    let value: String
    let label: String
    let sub: String
    let group: String
    let icon: Glyph?
    let swatch: String?
    let off: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      value = try f("value")
      label = try f("label")
      sub = try f("sub", "")
      group = try f("group", "")
      icon = try f.maybe("icon")
      swatch = try f.maybe("swatch")
      off = try f("off", false)
    }
  }

  struct Segmented: Decodable, Equatable {
    let options: [Opt]
    let value: String
    let strip: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      options = try f("options")
      value = try f("value")
      strip = try f("strip", false)
    }
  }

  struct Select: Decodable, Equatable {
    let options: [Opt]
    let value: [String]
    let placeholder: String
    let many: Bool
    let find: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      options = try f("options")
      value = try f("value")
      placeholder = try f("placeholder", "")
      many = try f("many", false)
      find = try f("find", false)
    }
  }

  enum FieldKind: String, Decodable { case words, email, url, tel, search, number, secret }

  struct Field: Decodable, Equatable {
    let value: String
    let seq: Int
    let placeholder: String
    let kind: FieldKind
    /// Least and most lines; most 0, no end.
    let lines: [Int]
    let long: Bool
    let align: TextAlign
    let mono: Bool
    let bare: Bool
    let most: Int?
    let first: Bool
    let fills: String
    /// Read and copied, not changed.
    let fixed: Bool
    /// It says where its caret is.
    let tells: Bool
    /// Where its caret goes as `seq` moves, in scalars from the start.
    let caret: Int?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      value = try f("value")
      seq = try f("seq")
      placeholder = try f("placeholder", "")
      kind = try f("kind", .words)
      lines = try f("lines")
      long = try f("long", false)
      align = try f("align", .start)
      mono = try f("mono", false)
      bare = try f("bare", false)
      most = try f.maybe("most")
      first = try f("first", false)
      fills = try f("fills", "")
      fixed = try f("fixed", false)
      tells = try f("tells", false)
      caret = try f.maybe("caret")
    }
  }

  struct When: Decodable, Equatable {
    let value: String
    let date: Bool
    let time: Bool
    let min: String
    let max: String
    let placeholder: String
    /// A 12 or a 24 hour clock; 0, the phone's own.
    let cycle: Int
    /// Its time is to the second.
    let seconds: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      cycle = try f("cycle", 0)
      seconds = try f("seconds", false)
      placeholder = try f("placeholder", "")
      value = try f("value")
      date = try f("date")
      time = try f("time")
      min = try f("min", "")
      max = try f("max", "")
    }
  }

  struct Wheel: Decodable, Equatable {
    let options: [Opt]
    let value: String
  }

  // MARK: What opens

  struct Popup: Decodable, Equatable {
    let open: Bool
    let side: Side
    let align: Align
    let hover: Bool
    let matchWidth: Bool
    /// How long a pointer rests before it opens, in ms; 0, the app's own time.
    let delay: Double

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      open = try f("open")
      side = try f("side")
      align = try f("align")
      hover = try f("hover", false)
      matchWidth = try f("matchWidth", false)
      delay = try f("delay", 0)
    }
  }

  struct MenuItem: Decodable, Equatable, Hashable {
    let id: String
    let label: String
    let icon: Glyph?
    let keys: String
    let on: Bool?
    let danger: Bool
    let off: Bool
    let items: [MenuItem]
    /// It names the items after it.
    let heading: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      heading = try f("heading", false)
      id = try f("id")
      label = try f("label")
      icon = try f.maybe("icon")
      keys = try f("keys", "")
      on = try f.maybe("on")
      danger = try f("danger", false)
      off = try f("off", false)
      items = try f("items", [])
    }
  }

  struct Menu: Decodable, Equatable {
    let items: [MenuItem]
    let context: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      items = try f("items")
      context = try f("context", false)
    }
  }

  enum ModalKind: String, Decodable { case dialog, alert, bottom, top, left, right }

  struct Modal: Decodable, Equatable {
    let open: Bool
    let kind: ModalKind
    let title: String
    let detail: String
    let snap: [CGFloat]
    /// What's behind it still answers.
    let free: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      open = try f("open")
      kind = try f("kind")
      title = try f("title", "")
      detail = try f("detail", "")
      snap = try f("snap", [])
      free = try f("free", false)
    }
  }

  struct Toast: Decodable, Equatable {
    let open: Bool
    let ms: Double

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      open = try f("open")
      ms = try f("ms")
    }
  }

  struct Swipe: Decodable, Equatable {
    let end: [MenuItem]
    let start: [MenuItem]

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      end = try f("end")
      start = try f("start", [])
    }
  }

  struct Pager: Decodable, Equatable {
    let index: Int
    let per: Int
    /// One page under another.
    let down: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      index = try f("index")
      per = try f("per")
      down = try f("down", false)
    }
  }

  // MARK: Live

  struct Feed: Decodable, Equatable {
    let tool: String
    let args: JSON
    let src: String
    let kind: String
    let every: Double
    let ratio: CGFloat
    let inputs: Bool
    let label: String
    let error: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      tool = try f("tool", "")
      args = try f("args", .null)
      src = try f("src", "")
      kind = try f("kind", "")
      every = try f("every")
      ratio = try f("ratio")
      inputs = try f("inputs", false)
      error = try f("error", "")
      label = try f("label", "")
    }
  }

  struct Model: Decodable, Equatable {
    let src: String
    let name: String
    let material: String
    let color: String?
    let layer: Double?
    let up: String
    let spin: Bool
    let busy: Bool
    let error: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      src = try f("src")
      name = try f("name", "")
      material = try f("material", "")
      color = try f.maybe("color")
      layer = try f.maybe("layer")
      up = try f("up", "")
      spin = try f("spin", false)
      busy = try f("busy", false)
      error = try f("error", "")
    }
  }

  struct Video: Decodable, Equatable {
    let src: String
    let poster: String
    let captions: String
    let title: String
    let autoplay: Bool
    let muted: Bool
    let again: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      src = try f("src")
      poster = try f("poster", "")
      captions = try f("captions", "")
      title = try f("title", "")
      autoplay = try f("autoplay", false)
      muted = try f("muted", false)
      again = try f("again", false)
    }
  }

  struct Audio: Decodable, Equatable {
    let src: String
    let title: String
    let by: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      src = try f("src")
      title = try f("title", "")
      by = try f("by", "")
    }
  }

  struct Widget: Decodable, Equatable {
    let app: String
    let name: String
    let input: JSON

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      app = try f("app")
      name = try f("name")
      input = try f("input", .null)
    }
  }

  // MARK: The house's parts

  struct Pair: Decodable, Equatable {
    let label: String
    let value: String
    let alert: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label")
      value = try f("value")
      alert = try f("alert", false)
    }
  }

  struct Row: Decodable, Equatable {
    let label: String
    let mark: Mark?
    let detail: String
    let note: String
    let alert: Bool
    let values: [String]
    let progress: Double?
    let ends: Double?
    let least: CGFloat
    let href: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label")
      mark = try f.maybe("mark")
      detail = try f("detail", "")
      note = try f("note", "")
      alert = try f("alert", false)
      values = try f("values", [])
      progress = try f.maybe("progress")
      ends = try f.maybe("ends")
      least = try f("least", 0)
      href = try f("href", "")
    }
  }

  struct PickGroup: Decodable, Equatable {
    let key: String
    let label: String
    let choices: [Opt]
    let swatches: Bool
    let custom: Bool
    let now: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      key = try f("key")
      label = try f("label", "")
      choices = try f("choices")
      swatches = try f("swatches", false)
      custom = try f("custom", false)
      now = try f("now", "")
    }
  }

  struct Pick: Decodable, Equatable {
    let label: String
    let swatch: String?
    let title: String
    let strong: Bool
    let press: Bool
    let packed: Bool
    let groups: [PickGroup]
    let busy: Bool
    let error: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label")
      swatch = try f.maybe("swatch")
      title = try f("title", "")
      strong = try f("strong", false)
      press = try f("press", false)
      packed = try f("packed", false)
      groups = try f("groups")
      busy = try f("busy", false)
      error = try f("error", "")
    }
  }

  struct Tick: Decodable, Equatable {
    let label: String
    let detail: String
    let done: Bool
    let busy: Bool
    let error: String

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label")
      detail = try f("detail", "")
      done = try f("done")
      busy = try f("busy", false)
      error = try f("error", "")
    }
  }

  struct Entry: Decodable, Equatable {
    let placeholder: String
    let busy: Bool
    let error: String
    let seq: Int

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      placeholder = try f("placeholder")
      busy = try f("busy", false)
      error = try f("error", "")
      seq = try f("seq")
    }
  }

  struct Diff: Decodable, Equatable {
    let title: String
    let before: String
    let after: String
    let added: Double?
    let removed: Double?
    let prose: Bool
    let rows: JSON

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      title = try f("title")
      before = try f("before", "")
      after = try f("after", "")
      added = try f.maybe("added")
      removed = try f.maybe("removed")
      prose = try f("prose", false)
      rows = try f("rows", .null)
    }
  }

  struct Gallery: Decodable, Equatable {
    let slider: Bool
    let index: Int
    /// A slider's frame, width over height; none, its first picture's.
    let ratio: CGFloat?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      slider = try f("slider", false)
      index = try f("index")
      ratio = try f.maybe("ratio")
    }
  }

  struct Meter: Decodable, Equatable {
    let label: String
    let fill: Double
    let figure: String
    let unit: String
    let cells: Int
    let alert: Bool
    let ink: String?
    let waiting: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label", "")
      fill = try f("fill")
      figure = try f("figure", "")
      unit = try f("unit", "")
      cells = try f("cells", 0)
      alert = try f("alert", false)
      ink = try f.maybe("ink")
      waiting = try f("waiting", false)
    }
  }

  // MARK: Charts

  enum Chart: Decodable, Equatable {
    case bars(labels: [String], series: [Series], stacked: Bool, horizontal: Bool, Shown)
    case lines(labels: [String], at: [Double], ticks: [String]?, series: [Series], filled: Bool, stacked: Bool, Shown)
    case spark(values: [Double?], ink: String?, filled: Bool)
    case donut(slices: [Slice], Shown)
    case points(series: [Points], x: String, y: String, Shown)
    case histogram(values: [Double], bins: Int?, Shown)
    case days(days: [Day], steps: [String], Shown)
    case svg(String, w: CGFloat, h: CGFloat)

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      let shown = try Shown(from: decoder)
      let chart: String = try f("chart")
      switch chart {
      case "bars":
        self = .bars(labels: try f("labels"), series: try f("series"), stacked: try f("stacked", false), horizontal: try f("horizontal", false), shown)
      case "lines":
        self = .lines(
          labels: try f("labels"), at: try f("at", []), ticks: try f.maybe("ticks"), series: try f("series"), filled: try f("filled", false),
          stacked: try f("stacked", false), shown)
      case "spark": self = .spark(values: try f("values"), ink: try f.maybe("ink"), filled: try f("filled", false))
      case "donut": self = .donut(slices: try f("slices"), shown)
      case "points": self = .points(series: try f("series"), x: try f("xLabel", ""), y: try f("yLabel", ""), shown)
      case "histogram": self = .histogram(values: try f("values"), bins: try f.maybe("bins"), shown)
      case "days": self = .days(days: try f("days"), steps: try f("steps", []), shown)
      case "svg": self = .svg(try f("svg"), w: try f("w"), h: try f("h"))
      default: throw DecodingError.dataCorruptedError(forKey: Name("chart"), in: f.box, debugDescription: "No chart called \(chart)")
      }
    }
  }

  struct Shown: Decodable, Equatable {
    let prefix: String
    let suffix: String
    let fmt: String
    let max: Double?
    let limit: Double?
    /// The figures its value axis is ticked at, and reaches; none, round steps.
    let marks: [Double]
    let lit: Int?
    let said: Bool
    let height: CGFloat?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      prefix = try f("prefix", "")
      suffix = try f("suffix", "")
      fmt = try f("fmt", "")
      max = try f.maybe("max")
      limit = try f.maybe("limit")
      marks = try f("marks", [])
      lit = try f.maybe("lit")
      said = try f("figures", false)
      height = try f.maybe("height")
    }
  }

  struct Series: Decodable, Equatable {
    let name: String
    let values: [Double?]
    let ink: String?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      name = try f("name")
      values = try f("values")
      ink = try f.maybe("ink")
    }
  }

  struct Slice: Decodable, Equatable {
    let label: String
    let value: Double

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      label = try f("label")
      value = try f("value")
    }
  }

  struct Points: Decodable, Equatable {
    let name: String
    /// `x`, `y` and a size each.
    let points: [[Double]]

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      name = try f("name")
      points = try f("points")
    }
  }

  struct Day: Decodable, Equatable {
    let date: String
    let value: Double

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      date = try f("date")
      value = try f("value")
    }
  }

  // MARK: How it's sized, placed and painted

  /// Points, or a share of the parent's.
  enum Len: Decodable, Equatable {
    case pt(CGFloat)
    case of(CGFloat)

    init(from decoder: Decoder) throws {
      if let n = try? decoder.singleValueContainer().decode(CGFloat.self) {
        self = .pt(n)
      } else {
        self = .of(try Fields(decoder)("of"))
      }
    }
  }

  struct Place: Decodable, Equatable {
    var top: Len?
    var right: Len?
    var bottom: Len?
    var left: Len?

    init(top: Len? = nil, right: Len? = nil, bottom: Len? = nil, left: Len? = nil) { (self.top, self.right, self.bottom, self.left) = (top, right, bottom, left) }

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      top = try f.maybe("top")
      right = try f.maybe("right")
      bottom = try f.maybe("bottom")
      left = try f.maybe("left")
    }
  }

  struct Edge: Decodable, Equatable {
    let weight: Weight
    var ink: String?

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      weight = try f("weight")
      ink = try f.maybe("ink")
    }
  }

  struct Paint: Decodable, Equatable {
    var bg: String?
    var fg: String?
    /// Top, right, bottom, left.
    var lines: [Edge?] = [nil, nil, nil, nil]
    var opacity: Double?

    init() {}

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      bg = try f.maybe("bg")
      fg = try f.maybe("fg")
      lines = try f("lines", [nil, nil, nil, nil])
      opacity = try f.maybe("opacity")
    }

    /// This with `over` painted over it.
    func under(_ over: Paint?) -> Paint {
      guard let over else { return self }
      var p = self
      p.bg = over.bg ?? bg
      p.fg = over.fg ?? fg
      p.opacity = over.opacity ?? opacity
      for i in 0..<4 { p.lines[i] = over.lines[i] ?? lines[i] }
      return p
    }
  }

  struct Style: Decodable, Equatable {
    var w: Len?
    var h: Len?
    var minW: Len?
    var maxW: Len?
    var minH: Len?
    var maxH: Len?
    var grow: CGFloat = 0
    var keep = false
    var align: Align?
    var aspect: CGFloat?
    /// Top, right, bottom, left.
    var pad: [CGFloat] = [0, 0, 0, 0]
    var margin: [CGFloat] = [0, 0, 0, 0]
    var place: Place?
    var paint = Paint()
    var radius: CGFloat = 0
    var clip = false
    var hover: Paint?
    var pressed: Paint?
    var focused: Paint?

    init() {}

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      w = try f.maybe("w")
      h = try f.maybe("h")
      minW = try f.maybe("minW")
      maxW = try f.maybe("maxW")
      minH = try f.maybe("minH")
      maxH = try f.maybe("maxH")
      grow = try f("grow", 0)
      keep = try f("keep", false)
      align = try f.maybe("align")
      aspect = try f.maybe("aspect")
      pad = try f("pad", [0, 0, 0, 0])
      margin = try f("margin", [0, 0, 0, 0])
      place = try f.maybe("place")
      paint = try Paint(from: decoder)
      radius = try f("radius", 0)
      clip = try f("clip", false)
      hover = try f.maybe("hover")
      pressed = try f.maybe("pressed")
      focused = try f.maybe("focused")
    }
  }

  // MARK: What it answers to, and says

  enum Focus: String, Decodable { case tab, quiet }

  struct Files: Decodable, Equatable {
    let accept: String
    let many: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      accept = try f("accept", "")
      many = try f("many", false)
    }
  }

  struct Sort: Decodable, Equatable {
    let axis: Axis
    let group: String
    /// One dropped on another goes in it.
    let nest: Bool

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      nest = try f("nest", false)
      axis = try f("axis")
      group = try f("group", "")
    }
  }

  struct On: Decodable, Equatable {
    var press = false
    var quiet = false
    var double = false
    var hover = false
    var hold: Double?
    var again = false
    var drag: Axis?
    var zoom = false
    var keys: [String] = []
    var letters = false
    var shortcut = ""
    var focus: Focus?
    var scroll = false
    var size = false
    var dismiss = false
    var trap = false
    var files: Files?
    var sort: Sort?
    var item = ""
    var lasso = false
    /// A wheel's or a trackpad's, on a desk: nothing here sends it.
    var wheel = false

    init() {}

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      press = try f("press", false)
      quiet = try f("quiet", false)
      double = try f("double", false)
      hover = try f("hover", false)
      hold = try f.maybe("hold")
      again = try f("again", false)
      drag = try f.maybe("drag")
      zoom = try f("zoom", false)
      keys = try f("keys", [])
      letters = try f("letters", false)
      shortcut = try f("shortcut", "")
      focus = try f.maybe("focus")
      scroll = try f("scroll", false)
      size = try f("size", false)
      dismiss = try f("dismiss", false)
      trap = try f("trap", false)
      files = try f.maybe("files")
      sort = try f.maybe("sort")
      item = try f("item", "")
      lasso = try f("lasso", false)
      wheel = try f("wheel", false)
    }
  }

  enum Role: String, Decodable {
    case button, link, heading, list, listItem, listBox, option, tree, treeItem, table, row, cell, columnHeader, tab, tabList, tabPanel,
      toolbar, menu, menuItem, checkBox, radio, radioGroup, slider, progress, image, group, status, alert, dialog, navigation
  }

  struct Said: Decodable, Equatable {
    var role: Role?
    var label = ""
    var value = ""
    var hint = ""
    var checked: Bool?
    var open: Bool?
    var picked: Bool?
    var off = false
    var busy = false
    var live: Bool?
    var level: Int?
    var hidden = false
    /// The column a table is sorted by: from the least up, or not.
    var rising: Bool?

    init() {}

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      role = try f.maybe("role")
      label = try f("label", "")
      value = try f("value", "")
      hint = try f("hint", "")
      checked = try f.maybe("checked")
      open = try f.maybe("open")
      picked = try f.maybe("picked")
      off = try f("off", false)
      busy = try f("busy", false)
      live = try f.maybe("live")
      level = try f.maybe("level")
      hidden = try f("hidden", false)
      rising = try f.maybe("rising")
    }
  }

  // MARK: What happened

  enum Phase: String { case start, move, end, cancel }

  struct Dropped: Hashable {
    let name: String
    let size: Double
    let type: String
  }

  enum Event {
    case press(mods: [String] = [])
    case double, hold, open, dismiss
    case change(JSON)
    case commit(JSON)
    case choose(String)
    case hover(Bool)
    case focus(Bool)
    case key(String)
    case drag(Phase, at: CGPoint, by: CGSize, speed: CGPoint, box: CGSize)
    case pointer(String, CGPoint)
    case zoom(by: CGFloat, at: CGPoint)
    case scroll(CGRect, inner: CGSize)
    case size(CGRect)
    case moved(item: String, from: String, index: Int)
    case lasso([String], add: Bool)
    case files([Dropped])
    case input(JSON)
    case played(Bool)
    case caret(Int)
    case loaded(CGSize)
    case into(item: String, from: String, into: String)
    case fault(String, line: Int?)

    var json: JSON {
      func n(_ v: CGFloat) -> JSON { .number(v.isFinite ? Double(v) : 0) }
      func of(_ name: String, _ fields: [String: JSON] = [:]) -> JSON { .object(fields.merging(["event": .string(name)]) { a, _ in a }) }
      switch self {
      case .press(let mods): return of("press", ["mods": .array(mods.map(JSON.string))])
      case .double: return of("double")
      case .hold: return of("hold")
      case .open: return of("open")
      case .dismiss: return of("dismiss")
      case .change(let v): return of("change", ["value": v])
      case .commit(let v): return of("commit", ["value": v])
      case .choose(let id): return of("choose", ["id": .string(id)])
      case .hover(let on): return of("hover", ["on": .bool(on)])
      case .focus(let on): return of("focus", ["on": .bool(on)])
      case .key(let key): return of("key", ["key": .string(key)])
      case .drag(let phase, let at, let by, let speed, let box):
        return of(
          "drag",
          [
            "phase": .string(phase.rawValue), "x": n(at.x), "y": n(at.y), "dx": n(by.width), "dy": n(by.height), "vx": n(speed.x), "vy": n(speed.y),
            "w": n(box.width), "h": n(box.height),
          ])
      case .pointer(let kind, let at): return of("pointer", ["kind": .string(kind), "x": n(at.x), "y": n(at.y)])
      case .zoom(let by, let at): return of("zoom", ["by": n(by), "x": n(at.x), "y": n(at.y)])
      case .scroll(let r, let inner):
        return of("scroll", ["x": n(r.minX), "y": n(r.minY), "w": n(r.width), "h": n(r.height), "innerW": n(inner.width), "innerH": n(inner.height)])
      case .size(let r): return of("size", ["x": n(r.minX), "y": n(r.minY), "w": n(r.width), "h": n(r.height)])
      case .moved(let item, let from, let index):
        return of("moved", ["item": .string(item), "from": .string(from), "index": .number(Double(index))])
      case .lasso(let items, let add): return of("lasso", ["items": .array(items.map(JSON.string)), "add": .bool(add)])
      case .files(let files):
        return of("files", ["files": .array(files.map { ["name": .string($0.name), "size": .number($0.size), "type": .string($0.type)] })])
      case .input(let v): return of("input", ["value": v])
      case .played(let on): return of("played", ["on": .bool(on)])
      case .caret(let at): return of("caret", ["at": .number(Double(at))])
      case .loaded(let size): return of("loaded", ["w": n(size.width), "h": n(size.height)])
      case .into(let item, let from, let into): return of("into", ["item": .string(item), "from": .string(from), "into": .string(into)])
      case .fault(let message, let line): return of("fault", ["message": .string(message), "line": JSON(line.map(Double.init))])
      }
    }
  }

  // MARK: What it asks

  struct Call: Equatable {
    let call: String
    let view: String
    let action: String
    let args: JSON
    let value: JSON
    let item: JSON
    let state: JSON
    /// What a person typed where nobody else sees it: never written down, to send later or at all.
    let isPrivate: Bool

    init(_ f: Fields) throws {
      isPrivate = try f("private", false)
      call = try f("call")
      view = try f("view")
      action = try f("action")
      args = try f("args", .null)
      value = try f("value", .null)
      item = try f("item", .null)
      state = try f("state", .null)
    }
  }

  enum Effect: Decodable, Equatable {
    case act(Call)
    case ask(Call)
    case state(JSON)
    case plot(call: String, spec: JSON, dark: Bool, w: Double, h: Double)
    case widget(String, input: JSON)
    case open(String)
    case copy(String)
    case focus(String)
    case reveal(String)
    case say(String, now: Bool)
    case end(String)
    case fault(block: String, node: String, line: Int?, nodeLine: Int, message: String)

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      let effect: String = try f("effect")
      switch effect {
      case "act": self = .act(try Call(f))
      case "ask": self = .ask(try Call(f))
      case "state": self = .state(try f("values"))
      case "plot": self = .plot(call: try f("call"), spec: try f("spec"), dark: try f("dark"), w: try f("w"), h: try f("h"))
      case "widget": self = .widget(try f("widget"), input: try f("input", .null))
      case "open": self = .open(try f("href"))
      case "copy": self = .copy(try f("text"))
      case "focus": self = .focus(try f("view"))
      case "reveal": self = .reveal(try f("view"))
      case "say": self = .say(try f("text"), now: try f("now"))
      case "end": self = .end(try f("view"))
      case "fault":
        self = .fault(block: try f("block"), node: try f("node"), line: try f.maybe("line"), nodeLine: try f("nodeLine"), message: try f("message"))
      default: throw DecodingError.dataCorruptedError(forKey: Name("effect"), in: f.box, debugDescription: "No effect called \(effect)")
      }
    }
  }

  // MARK: Drawings

  struct Meta: Decodable, Equatable {
    var title = ""
    var ratio: Double?
    var fills = false
  }

  enum Family: String, Decodable { case sans, serif, mono, rounded }
  enum Base: String, Decodable { case middle, alphabetic, top, bottom }

  struct Stop: Decodable, Equatable {
    let at: CGFloat
    let ink: String

    init(from decoder: Decoder) throws {
      var c = try decoder.unkeyedContainer()
      at = try c.decode(CGFloat.self)
      ink = try c.decode(String.self)
    }
  }

  enum Ink: Decodable, Equatable {
    case flat(String)
    case linear([CGFloat], [Stop], m: [CGFloat])
    case radial([CGFloat], [Stop], m: [CGFloat])
    case conic([CGFloat], [Stop], m: [CGFloat])

    init(from decoder: Decoder) throws {
      if let flat = try? decoder.singleValueContainer().decode(String.self) {
        self = .flat(flat)
        return
      }
      let f = try Fields(decoder)
      if let p: [CGFloat] = try f.maybe("linear") {
        self = .linear(p, try f("stops"), m: try f("m"))
      } else if let p: [CGFloat] = try f.maybe("radial") {
        self = .radial(p, try f("stops"), m: try f("m"))
      } else {
        self = .conic(try f("conic"), try f("stops"), m: try f("m"))
      }
    }
  }

  struct Drawing: Decodable, Equatable {
    let ops: [Op]
    let again: Double?
  }

  enum Op: Decodable, Equatable {
    case fill(d: [CGFloat], Ink, alpha: Double)
    case text(Words)

    struct Words: Decodable, Equatable {
      let t: String
      let size: CGFloat
      let weight: Int
      let family: Family
      let align: TextAlign
      let base: Base
      let width: CGFloat?
      let m: [CGFloat]
      let ink: Ink
      let alpha: Double?
    }

    init(from decoder: Decoder) throws {
      let f = try Fields(decoder)
      let op: String = try f("op")
      switch op {
      case "fill": self = .fill(d: try f("d"), try f("ink"), alpha: try f("alpha", 1))
      case "text": self = .text(try Words(from: decoder))
      default: throw DecodingError.dataCorruptedError(forKey: Name("op"), in: f.box, debugDescription: "No op called \(op)")
      }
    }
  }

  // MARK: Where it's drawn

  struct Look: Encodable, Equatable {
    var dark = true
    var bg = ""
    var hover = ""
    var ink = ""
    var ink2 = ""
    var ink3 = ""
    var hair = ""
    var section = ""
    var strong = ""
    var go = ""
    var needs = ""
    var running = ""
    var danger = ""
    var series: [String] = []
    var steps: [String] = []
  }

  enum Spot: String, Encodable { case chat, column, window, tile }

  struct Env: Encodable, Equatable {
    var me: String
    var look = Look()
    var form = "phone"
    var keys = "mac"
    var spot = Spot.chat
    var width: Double?
    var agent = false
    var still = false
    /// The person's time zone by name: a phone's app can't read the system's file.
    var zone = TimeZone.current.identifier
  }

  struct Frame: Encodable {
    let t: Double
    let w: CGFloat
    let h: CGFloat
    let scale: CGFloat
  }
}
