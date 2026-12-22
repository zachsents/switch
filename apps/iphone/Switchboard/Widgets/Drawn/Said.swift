import SwiftUI

/// What VoiceOver says of a view: what it's called and is, its value and state, how to use it; and
/// for one that's live, its words as they change.
struct JotSaid: ViewModifier {
  let node: JotNode

  func body(content: Content) -> some View {
    let own = node.own
    let said = own.said
    content
      .disabled(said.off || own.busy)
      .opacity(said.off && own.isControl ? 0.4 : 1)
      .when(!said.isPlain) { view in
        view
          .modifier(Held(node: node))
          .accessibilityAddTraits(traits(said, press: own.on.press))
          .when(!said.label.isEmpty) { $0.accessibilityLabel(said.label) }
          .when(!value(said).isEmpty) { $0.accessibilityValue(value(said)) }
          .when(!said.hint.isEmpty) { $0.accessibilityHint(said.hint) }
          .when(said.level != nil) { $0.accessibilityHeading(AccessibilityHeadingLevel(rawValue: UInt(min(6, max(1, said.level ?? 1)))) ?? .unspecified) }
          .accessibilityHidden(said.hidden)
          .when(said.live != nil) { $0.modifier(Live(node: node, now: said.live == true)) }
      }
      .when(own.on.press || own.on.double || own.isKey) { $0.accessibilityIdentifier("jot-\(node.id)") }
  }

  /// One thing to VoiceOver, or a group of the things in it.
  private struct Held: ViewModifier {
    let node: JotNode

    func body(content: Content) -> some View {
      let said = node.own.said
      if node.kids.isEmpty || node.own.isKey || node.own.on.press && !node.acts {
        content
      } else if said.role == .image || said.role == .heading || said.role == .progress || (!said.label.isEmpty && !node.acts && !said.groups) {
        content.accessibilityElement(children: said.label.isEmpty ? .combine : .ignore)
      } else {
        content.accessibilityElement(children: .contain)
      }
    }
  }

  private func value(_ said: Jot.Said) -> String {
    var words: [String] = []
    if !said.value.isEmpty { words.append(said.value) }
    if let on = said.checked { words.append(on ? "On" : "Off") }
    if let up = said.rising { words.append(up ? "Ascending" : "Descending") }
    if let open = said.open { words.append(open ? "Expanded" : "Collapsed") }
    if said.busy { words.append("Loading") }
    return words.joined(separator: ", ")
  }

  private func traits(_ said: Jot.Said, press: Bool) -> AccessibilityTraits {
    var traits: AccessibilityTraits = []
    switch said.role {
    case .button, .menuItem: _ = traits.insert(.isButton)
    case .link: _ = traits.insert(.isLink)
    case .heading, .columnHeader: _ = traits.insert(.isHeader)
    case .image: _ = traits.insert(.isImage)
    case .checkBox, .radio: _ = traits.insert(.isToggle)
    case .tabList: _ = traits.insert(.isTabBar)
    case .status, .progress: _ = traits.insert(.updatesFrequently)
    case .dialog, .alert: _ = traits.insert(.isModal)
    default: break
    }
    if said.picked == true { _ = traits.insert(.isSelected) }
    return traits
  }

  private struct Live: ViewModifier {
    let node: JotNode
    let now: Bool

    func body(content: Content) -> some View {
      content.onChange(of: node.words) { _, words in
        guard !words.isEmpty else { return }
        var said = AttributedString(words)
        said.accessibilitySpeechAnnouncementPriority = now ? .high : .default
        AccessibilityNotification.Announcement(said).post()
      }
    }
  }
}

extension Jot.Said {
  /// Nothing said of it but that it's off.
  var isPlain: Bool {
    var other = self
    other.off = false
    return other == Jot.Said()
  }

  /// A thing made of things.
  var groups: Bool {
    switch role {
    case .list, .listBox, .tree, .table, .row, .tabList, .tabPanel, .toolbar, .menu, .radioGroup, .group, .navigation, .dialog, .alert: true
    default: false
    }
  }
}

extension Jot.Own {
  /// A control that doesn't dim itself when it's off (a key does).
  var isControl: Bool {
    switch part {
    case .toggle, .check, .slider, .segmented, .select, .field, .when, .wheel: true
    default: false
    }
  }

  /// Its call is out: no press.
  var busy: Bool { if case .key(let key) = part { key.busy } else { false } }
}

extension JotNode {
  /// Every word in it, for a live region.
  var words: String {
    var all: [String] = []
    walk { node in
      if node.own.said.hidden { return }
      if !node.own.said.label.isEmpty { return all.append(node.own.said.label) }
      switch node.own.part {
      case .text(let text): all.append(text.words)
      case .pair(let pair): all.append("\(pair.label) \(pair.value)")
      case .row(let row): all.append(([row.label, row.detail] + row.values).filter { !$0.isEmpty }.joined(separator: " "))
      case .meter(let meter): all.append("\(meter.label) \(meter.figure)\(meter.unit)")
      case .markdown(let md): all.append(md)
      default: break
      }
    }
    return all.joined(separator: " ")
  }
}
