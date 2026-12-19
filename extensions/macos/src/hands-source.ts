// The Swift helper's source, compiled on the Mac that runs it (hands.ts). A raw string keeps its
// backslashes; it holds no backtick and no dollar-brace.
export const source = String.raw`// The macOS extension's hands: what needs Accessibility, CoreGraphics or AppKit, one call per run.
// "hands <op> [json]" prints one JSON value, or {"error": ...} and exits 1; "follow" runs on, a
// line per change, until its standard input closes. Ported from Switchboard's
// sb-macos (ax.rs, ui.rs, screen.rs). Accessibility and Screen Recording are the signed host app's,
// which this runs under.
import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import IOKit.ps
import IOKit.pwr_mgt

/// What went wrong; refused: a no to what the caller asked (the screen locked, no such element,
/// a malformed step), the helper working as it should, not a fault of its own.
struct Failure: Error {
  let message: String
  var refused = false
}

func fail(_ message: String) -> Failure { Failure(message: message) }
func refuse(_ message: String) -> Failure { Failure(message: message, refused: true) }

func emit(_ value: Any) {
  let data = (try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed])) ?? Data("null".utf8)
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data("\n".utf8))
}

// MARK: Accessibility

func attribute(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &value) == .success ? value : nil
}

func text(_ e: AXUIElement, _ name: String) -> String? {
  guard let s = attribute(e, name) as? String, !s.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
  return s
}

/// Words that name a field whose value is a secret: a password, a security code, a PIN, a one-time
/// code, a key. Checked on what names the field (title, description, placeholder, help); its
/// identifier, often run together (Field-cvcInput), by the parts in CONCEALED_IDS.
let concealedWords = try! NSRegularExpression(
  pattern: "(?<![\\p{L}\\p{N}])(cvc2?|cvv2?|csc|cid|security[ _-]?code|card[ _-]?code|verification[ _-]?(code|value)|pin([ _-]?(code|number))?|passcode|pass[ _-]?word|passphrase|one[ _-]?time[ _-]?(code|password|passcode)|otp|2fa|cc[ _-]?csc|api[ _-]?key|secret[ _-]?key|access[ _-]?token)(?![\\p{L}])",
  options: [.caseInsensitive])
let concealedIds = ["cvc", "cvv", "csc", "password", "passcode", "securitycode", "security-code", "security_code", "onetimecode", "one-time-code", "cc-csc", "cccsc", "pincode", "pin-code", "pin_code"]
/// Roles whose value is what was typed into them, rather than a label's words.
let fieldRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSecureTextField", "AXSearchField"]

/// The fields a secret went into (set or type with secret), by signature: given by the caller, who
/// keeps them across runs, and those this run filled.
var concealedFields = Set<String>()
var newlyConcealed: [String] = []

/// What tells a field apart across runs: its app, role and the words that name it.
func signature(_ e: AXUIElement) -> String {
  var pid: pid_t = 0
  AXUIElementGetPid(e, &pid)
  let parts = ["AXRole", "AXSubrole", "AXTitle", "AXDescription", "AXIdentifier", "AXPlaceholderValue", "AXDOMIdentifier", "AXHelp"].map { text(e, $0) ?? "" }
  return ([String(pid)] + parts).joined(separator: "\u{1f}")
}

func remember(_ e: AXUIElement) {
  let sig = signature(e)
  if !concealedFields.contains(sig) {
    concealedFields.insert(sig)
    newlyConcealed.append(sig)
  }
}

/// Whether a field's value is never shown: a secure field, one named as a secret's, or one a secret
/// went into.
func concealed(_ e: AXUIElement) -> Bool {
  let role = text(e, "AXRole") ?? ""
  let subrole = text(e, "AXSubrole") ?? ""
  if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return true }
  if !fieldRoles.contains(role) { return false }
  if concealedFields.contains(signature(e)) { return true }
  var names = ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXHelp"].compactMap { text(e, $0) }
  if let label = attribute(e, "AXTitleUIElement"), CFGetTypeID(label) == AXUIElementGetTypeID(),
    let t = text(label as! AXUIElement, "AXValue") ?? text(label as! AXUIElement, "AXTitle")
  {
    names.append(t)
  }
  for n in names where concealedWords.firstMatch(in: n, range: NSRange(n.startIndex..., in: n)) != nil {
    return true
  }
  let ids = ["AXIdentifier", "AXDOMIdentifier"].compactMap { text(e, $0)?.lowercased() }
  return ids.contains { id in concealedIds.contains { id.contains($0) } }
}

/// What a field holds, as it may be shown: a concealed one's never.
func valueText(_ e: AXUIElement) -> String? {
  guard let v = rawValue(e) else { return nil }
  return concealed(e) ? "[concealed]" : v
}

func rawValue(_ e: AXUIElement) -> String? {
  guard let v = attribute(e, "AXValue") else { return nil }
  if let s = v as? String { return s.trimmingCharacters(in: .whitespaces).isEmpty ? nil : s }
  if CFGetTypeID(v) == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) ? "true" : "false" }
  if let n = v as? NSNumber { return n.stringValue }
  return nil
}

func children(_ e: AXUIElement) -> [AXUIElement] {
  guard let list = attribute(e, "AXChildren") as? [AnyObject] else { return [] }
  return list.compactMap { item in
    CFGetTypeID(item) == AXUIElementGetTypeID() ? (item as! AXUIElement) : nil
  }
}

func clip(_ s: String?, _ max: Int) -> String? {
  guard let s else { return nil }
  return s.count > max ? String(s.prefix(max)) + "\u{2026}" : s
}

func describe(_ e: AXUIElement, value: Bool = true) -> String {
  var line = text(e, "AXRole") ?? "?"
  if let t = text(e, "AXTitle") { line += " \"\(t.prefix(80))\"" }
  if let d = text(e, "AXDescription") { line += " desc=\"\(d.prefix(80))\"" }
  if value, let v = valueText(e) { line += " value=\"\(v.prefix(80))\"" }
  if let i = text(e, "AXIdentifier") { line += " id=\"\(i.prefix(80))\"" }
  if let enabled = attribute(e, "AXEnabled"), CFGetTypeID(enabled) == CFBooleanGetTypeID(),
    !CFBooleanGetValue((enabled as! CFBoolean))
  {
    line += " (disabled)"
  }
  return line
}

struct Match {
  let role: String?
  let needle: String?
  init(_ raw: Any?) {
    let m = raw as? [String: Any] ?? [:]
    role = m["role"] as? String
    needle = m["text"] as? String
  }
  var empty: Bool { role == nil && needle == nil }
  func matches(_ e: AXUIElement) -> Bool {
    if let role, text(e, "AXRole") != role { return false }
    guard let wanted = needle?.lowercased() else { return role != nil }
    let texts = ["AXTitle", "AXDescription", "AXIdentifier", "AXHelp"].compactMap { text(e, $0) } + [valueText(e)].compactMap { $0 }
    return texts.contains { $0.lowercased().contains(wanted) }
  }
}

func search(_ root: AXUIElement, _ m: Match) -> [AXUIElement] {
  var found: [AXUIElement] = []
  var queue = children(root)
  var seen = 0
  while !queue.isEmpty, seen < 4000 {
    let e = queue.removeFirst()
    seen += 1
    if m.matches(e) { found.append(e) }
    queue.append(contentsOf: children(e))
  }
  return found
}

func outline(_ root: AXUIElement, _ depth: Int) -> String {
  var lines: [String] = []
  func walk(_ e: AXUIElement, _ level: Int) {
    if lines.count >= 600 || level > depth { return }
    lines.append(String(repeating: "  ", count: level) + describe(e))
    for c in children(e) { walk(c, level + 1) }
  }
  for c in children(root) { walk(c, 0) }
  return lines.joined(separator: "\n")
}

func setAttribute(_ e: AXUIElement, _ name: String, _ value: Any) throws {
  let v: CFTypeRef
  if let b = value as? Bool { v = b as CFBoolean } else if let s = value as? String { v = s as CFString } else {
    throw refuse("set takes a string or a boolean")
  }
  let err = AXUIElementSetAttributeValue(e, name as CFString, v)
  if err != .success { throw fail("setting \(name) failed (\(err.rawValue))") }
}

// MARK: Apps, screen, input

func front() -> NSRunningApplication? { NSWorkspace.shared.frontmostApplication }

/// An app by name or bundle id; of several copies, the first a tool didn't start.
func app(_ name: String) -> NSRunningApplication? {
  let wanted = name.lowercased()
  let copies = NSWorkspace.shared.runningApplications.filter {
    $0.localizedName?.lowercased() == wanted || $0.bundleIdentifier?.lowercased() == wanted
  }
  return copies.first
}

func windowTitle(_ pid: pid_t) -> String? {
  let root = AXUIElementCreateApplication(pid)
  guard let w = attribute(root, "AXFocusedWindow") else { return nil }
  return text(w as! AXUIElement, "AXTitle")
}

func idleSeconds() -> Double {
  CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
}

func locked() -> Bool {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
  if let b = session["CGSSessionScreenIsLocked"] as? Bool { return b }
  if let n = session["CGSSessionScreenIsLocked"] as? Int { return n != 0 }
  return false
}

/// When opening a locked screen takes the password: "never", "immediately" or seconds.
func passwordSetting() -> Any? {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: "/usr/sbin/sysadminctl")
  p.arguments = ["-screenLock", "status"]
  let pipe = Pipe()
  p.standardError = pipe
  p.standardOutput = pipe
  guard (try? p.run()) != nil else { return nil }
  p.waitUntilExit()
  let said = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
  if said.contains("screenLock is off") { return "never" }
  guard let rest = said.components(separatedBy: "screenLock delay is ").dropFirst().first,
    let word = rest.split(separator: " ").first
  else { return nil }
  return word == "immediate" ? "immediately" : Int(word)
}

func post(_ code: CGKeyCode, flags: CGEventFlags = []) {
  for down in [true, false] {
    let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
    e?.flags = flags
    e?.post(tap: .cghidEventTap)
    usleep(15000)
  }
}

/// Tells the system a person is at the Mac, as a real key or click would. The lock screen, once
/// the person has gone idle, holds a password's check until they're active again and fails it
/// after five seconds ("The user did not become active for authentication") without checking it;
/// posted keystrokes don't count as activity, so it's declared here.
func declareActive() {
  var id: IOPMAssertionID = 0
  if IOPMAssertionDeclareUserActivity("Switch: typing on the lock screen" as CFString, kIOPMUserActiveLocal, &id) == kIOReturnSuccess {
    IOPMAssertionRelease(id)
  }
}

/// Opens a locked screen that takes no password (Escape takes the shield down); fails otherwise.
func openScreen() throws {
  if !locked() { return }
  let setting = passwordSetting()
  if setting as? String == "immediately" { throw refuse("The screen is locked behind the user's password") }
  declareActive()
  post(53)
  for _ in 0..<30 {
    usleep(100_000)
    if !locked() {
      usleep(500_000)
      return
    }
  }
  throw refuse("The screen is locked behind the user's password")
}

let keycodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
  "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
  "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34,
  "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
  "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "\u{60}": 50, "delete": 51, "backspace": 51,
  "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126,
]

func pressKeys(_ combo: String) throws {
  let parts = combo.split(separator: "+").map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
  guard let key = parts.last, let code = keycodes[key] else { throw refuse("no key in \(combo)") }
  var flags: CGEventFlags = []
  for m in parts.dropLast() {
    switch m {
    case "cmd", "command": flags.insert(.maskCommand)
    case "shift": flags.insert(.maskShift)
    case "option", "alt": flags.insert(.maskAlternate)
    case "ctrl", "control": flags.insert(.maskControl)
    default: throw refuse("no modifier \(m); use cmd, shift, option or ctrl")
    }
  }
  post(code, flags: flags)
}

/// The key and modifiers the active keyboard layout (else an ASCII-capable one) types a character
/// with, found by translating each key; nil when no single keystroke makes it (a dead key's, an emoji).
func stroke(_ c: Character) -> (key: CGKeyCode, flags: CGEventFlags)? {
  let want = Array(String(c).utf16)
  for source in [TISCopyCurrentKeyboardLayoutInputSource(), TISCopyCurrentASCIICapableKeyboardLayoutInputSource()] {
    guard let input = source?.takeRetainedValue(),
      let raw = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData)
    else { continue }
    let data = Unmanaged<CFData>.fromOpaque(raw).takeUnretainedValue() as Data
    let found: (CGKeyCode, CGEventFlags)? = data.withUnsafeBytes { bytes in
      guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
      // Plain first, then shift, option, both; the keypad never (its codes differ from the main block's).
      for (state, flags) in [(0, []), (shiftKey >> 8, .maskShift), (optionKey >> 8, .maskAlternate),
        ((shiftKey | optionKey) >> 8, [.maskShift, .maskAlternate])] as [(Int, CGEventFlags)] {
        for key in 0..<0x7f where !(0x41...0x5c).contains(key) {
          var dead: UInt32 = 0
          var out = [UniChar](repeating: 0, count: 4)
          var length = 0
          let status = UCKeyTranslate(layout, UInt16(key), UInt16(kUCKeyActionDown), UInt32(state), UInt32(LMGetKbdType()),
            OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &out)
          if status == noErr, Array(out[0..<length]) == want { return (CGKeyCode(key), flags) }
        }
      }
      return nil
    }
    if let found { return found }
  }
  return nil
}

/// Brings up a locked screen's password prompt, with its field focused, by clicking the screen's
/// background, as a person would: a key doesn't bring it up on a screen locked by hand, and Escape
/// on a prompt already up puts the display to sleep instead.
func raisePrompt() {
  let b = CGDisplayBounds(CGMainDisplayID())
  let p = CGPoint(x: b.minX + b.width * 0.15, y: b.minY + b.height * 0.5)
  for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
    CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(type == .leftMouseUp ? 1_000_000 : 60_000)
  }
}

func keyEvent(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags, _ text: Character? = nil) {
  let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
  e?.flags = flags
  // The character too, as a keyboard's event carries it, for a reader of the text over the key.
  if let text {
    let units = Array(String(text).utf16)
    e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
  }
  e?.post(tap: .cghidEventTap)
}

/// Types text as the real keystrokes the layout makes it with (shift and option pressed around
/// each), as a keyboard would, so a secure field and the login window, which read the key rather
/// than the event's text, get the right characters; only a character no key makes goes as text.
func typeText(_ s: String) {
  for c in s {
    if c == "\n" || c == "\r\n" || c == "\t" {
      post(c == "\t" ? 48 : 36)
      continue
    }
    if let (key, flags) = stroke(c) {
      let shift: CGEventFlags = flags.contains(.maskShift) ? .maskShift : []
      if flags.contains(.maskShift) { keyEvent(56, true, shift) }
      if flags.contains(.maskAlternate) { keyEvent(58, true, flags) }
      keyEvent(key, true, flags, c)
      keyEvent(key, false, flags, c)
      if flags.contains(.maskAlternate) { keyEvent(58, false, shift) }
      if flags.contains(.maskShift) { keyEvent(56, false, []) }
    } else {
      let units = Array(String(c).utf16)
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
        e?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        e?.post(tap: .cghidEventTap)
      }
    }
    usleep(8000)
  }
}

// MARK: Ops

func glance() -> [String: Any] {
  var out: [String: Any] = [
    "idle": idleSeconds(), "locked": locked(), "trusted": AXIsProcessTrusted(),
  ]
  if let f = front() {
    out["app"] = f.localizedName ?? ""
    out["bundle"] = f.bundleIdentifier ?? ""
    out["pid"] = Int(f.processIdentifier)
    if AXIsProcessTrusted(), let w = windowTitle(f.processIdentifier) { out["window"] = w }
  }
  return out
}

func focused(_ pid: pid_t) -> Any {
  let root = AXUIElementCreateApplication(pid)
  guard let raw = attribute(root, "AXFocusedUIElement") else { return NSNull() }
  let e = raw as! AXUIElement
  let secure = text(e, "AXSubrole") == "AXSecureTextField"
  var out: [String: Any] = ["role": text(e, "AXRole") ?? "", "secure": secure]
  if concealed(e) {
    out["concealed"] = true
  } else {
    if let v = clip(text(e, "AXValue"), 3000) { out["text"] = v }
    if let s = clip(text(e, "AXSelectedText"), 3000) { out["selection"] = s }
  }
  if let d = text(e, "AXDescription") { out["description"] = d }
  return out
}

func windows(_ pid: Int) -> [[String: Any]] {
  let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
  return list.compactMap { w in
    guard (w[kCGWindowOwnerPID as String] as? Int) == pid, (w[kCGWindowLayer as String] as? Int) == 0 else { return nil }
    let b = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    return [
      "id": w[kCGWindowNumber as String] as? Int ?? 0, "name": w[kCGWindowName as String] as? String ?? "",
      "onScreen": w[kCGWindowIsOnscreen as String] as? Bool ?? false,
      "width": b["Width"] as? Double ?? 0, "height": b["Height"] as? Double ?? 0,
    ]
  }
}

// macOS asking the person something on screen: privacy and network prompts, the Accessibility
// warning. The same process shows "<app> quit unexpectedly", which asks nobody anything.
let prompters = ["UserNotificationCenter", "universalAccessAuthWarn"]

func words(_ e: AXUIElement, _ depth: Int, _ out: inout [String], _ buttons: inout [AXUIElement]) {
  let role = text(e, "AXRole") ?? ""
  if role == "AXStaticText", let v = valueText(e), !v.isEmpty { out.append(v) }
  if role == "AXButton" { buttons.append(e) }
  if depth > 0 { for c in children(e) { words(c, depth - 1, &out, &buttons) } }
}

func crashed(_ lines: [String]) -> String? {
  for line in lines {
    for tail in [" quit unexpectedly", " quit while reopening windows"] {
      if let r = line.range(of: tail) {
        let name = line[..<r.lowerBound].trimmingCharacters(in: CharacterSet(charactersIn: " \u{201C}\u{201D}\""))
        if !name.isEmpty { return name }
      }
    }
  }
  return nil
}

/// The prompts waiting on screen, each with its words; crash dialogs answered with Ignore when
/// dismiss, and the apps that crashed.
func prompts(_ dismiss: Bool) -> [String: Any] {
  let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
  var pids = Set<Int>()
  var windows = 0
  for w in list {
    if let o = w[kCGWindowOwnerName as String] as? String, prompters.contains(o) {
      windows += 1
      if let p = w[kCGWindowOwnerPID as String] as? Int { pids.insert(p) }
    }
  }
  var waiting: [[String: Any]] = []
  var dismissed: [String] = []
  if !AXIsProcessTrusted() { return ["windows": windows, "waiting": waiting, "dismissed": dismissed, "trusted": false] }
  for pid in pids {
    let root = AXUIElementCreateApplication(pid_t(pid))
    let owner = NSRunningApplication(processIdentifier: pid_t(pid))?.localizedName ?? ""
    let wins = (attribute(root, "AXWindows") as? [AXUIElement]) ?? []
    for win in wins {
      var lines: [String] = []
      var buttons: [AXUIElement] = []
      words(win, 8, &lines, &buttons)
      let names = buttons.map { text($0, "AXTitle") ?? "" }
      if dismiss, let app = crashed(lines),
         let i = ["Ignore", "OK", "Close", "Cancel"].lazy.compactMap({ want in names.firstIndex { $0.caseInsensitiveCompare(want) == .orderedSame } }).first {
        if AXUIElementPerformAction(buttons[i], "AXPress" as CFString) == .success {
          dismissed.append(app)
          continue
        }
      }
      waiting.append(["owner": owner, "words": Array(lines.prefix(6)), "buttons": names])
    }
  }
  return ["windows": windows, "waiting": waiting, "dismissed": dismissed, "trusted": true]
}

func step(_ s: [String: Any], _ defaultApp: String?) throws -> Any {
  guard let op = s["op"] as? String else { throw refuse("a step needs op: tree, find, press, set, focus, keys, type, wait") }
  if !AXIsProcessTrusted() { throw fail("No Accessibility permission") }
  let keyed = ["keys", "type", "focus"].contains(op)
  if op == "type", let ref = s["secret"] as? String, locked() {
    // A secret typed on a screen locked behind the password is that password: it opens the screen.
    let value = try secret(s)
    declareActive()
    raisePrompt()
    typeText(value)
    usleep(200_000)
    declareActive()
    post(36)
    for _ in 0..<50 {
      usleep(200_000)
      if !locked() {
        usleep(800_000)
        return ["unlocked": true, "typed": value.count, "secret": ref]
      }
    }
    throw fail("The screen stayed locked after typing \(ref) into it")
  }
  if keyed { try openScreen() }
  let named = s["app"] as? String ?? defaultApp
  guard let target = named.map(app) ?? front() else { throw refuse("\(named ?? "No app") isn't running") }
  let name = target.localizedName ?? named ?? ""
  let root = AXUIElementCreateApplication(target.processIdentifier)
  let m = Match(s["match"])
  let index = s["index"] as? Int ?? 0
  func nth() throws -> AXUIElement {
    let found = search(root, m)
    guard index < found.count else { throw refuse("\(found.count) elements in \(name) match; none at index \(index)") }
    return found[index]
  }
  if keyed && named != nil {
    target.activate()
    usleep(150_000)
  }
  switch op {
  case "tree": return ["app": name, "tree": outline(root, s["depth"] as? Int ?? 12)]
  case "find": return ["app": name, "found": search(root, m).prefix(50).map { describe($0) }]
  case "press":
    let e = try nth()
    let err = AXUIElementPerformAction(e, "AXPress" as CFString)
    if err != .success { throw fail("pressing it failed (\(err.rawValue))") }
    return ["pressed": describe(e)]
  case "set" where s["secret"] is String:
    let e: AXUIElement
    if m.empty {
      guard let raw = attribute(root, "AXFocusedUIElement") else { throw refuse("Nothing has focus in \(name)") }
      e = raw as! AXUIElement
    } else {
      e = try nth()
    }
    let value = try secret(s)
    try setAttribute(e, "AXValue", value)
    // A secure field reads back as dots, one for each character, or as nothing at all.
    let held = (text(e, "AXValue") ?? "").count
    let secure = text(e, "AXSubrole") == "AXSecureTextField"
    if held != value.count && !(secure && held == 0) {
      try? setAttribute(e, "AXValue", "")
      throw refuse("\(describe(e, value: false)) held \(held) characters after setting it, not its \(value.count), so I emptied it: try type")
    }
    remember(e)
    return ["set": "AXValue", "on": describe(e, value: false), "secret": s["secret"] as! String, "characters": value.count]
  case "set":
    guard let value = s["value"] else { throw refuse("set needs value") }
    let attr = s["attribute"] as? String ?? "AXValue"
    if m.empty {
      try setAttribute(root, attr, value)
      return ["set": attr, "on": name]
    }
    let e = try nth()
    try setAttribute(e, attr, value)
    return ["set": attr, "on": describe(e)]
  case "focus": return ["focused": name]
  case "keys":
    guard let keys = s["keys"] as? String else { throw refuse("keys needs keys, like cmd+shift+g") }
    try pressKeys(keys)
    return ["pressed": keys]
  case "type" where s["secret"] is String:
    let value = try secret(s)
    typeText(value)
    // Where it went: the field with focus, its value concealed from here on.
    if let raw = attribute(root, "AXFocusedUIElement"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
      remember(raw as! AXUIElement)
    }
    return ["typed": value.count, "secret": s["secret"] as! String]
  case "type":
    guard let t = s["text"] as? String else { throw refuse("type needs text") }
    typeText(t)
    return ["typed": t.count]
  case "wait":
    let gone = s["gone"] as? Bool ?? false
    let deadline = Date().addingTimeInterval(Double(min(s["timeout_ms"] as? Int ?? 10000, 600_000)) / 1000)
    while true {
      let found = search(AXUIElementCreateApplication(target.processIdentifier), m)
      if !gone, index < found.count { return ["found": describe(found[index])] }
      if gone, index >= found.count { return ["gone": true] }
      if Date() > deadline { throw refuse(gone ? "It didn't go away in \(name) in time" : "Nothing matched in \(name) in time") }
      usleep(250_000)
    }
  default: throw refuse("no ui op \(op)")
  }
}

/// The vault's secrets a ui call puts in, by reference, read from standard input (never the command line).
var secrets: [String: String] = [:]

func secret(_ s: [String: Any]) throws -> String {
  let ref = s["secret"] as? String ?? ""
  guard let value = secrets[ref] else { throw refuse("\(ref) didn't come from the vault") }
  return value
}

func ui(_ args: [String: Any]) throws -> Any {
  if args["secrets"] as? Bool == true {
    let given = FileHandle.standardInput.readDataToEndOfFile()
    secrets = (try? JSONSerialization.jsonObject(with: given)) as? [String: String] ?? [:]
  }
  let defaultApp = args["app"] as? String
  let steps = args["steps"] as? [[String: Any]] ?? [args]
  var done: [Any] = []
  defer { if !newlyConcealed.isEmpty { emitConcealed() } }
  for (i, s) in steps.enumerated() {
    do {
      done.append(try step(s, defaultApp))
    } catch let e as Failure where steps.count > 1 {
      throw Failure(
        message: "step \(i + 1) (\(s["op"] as? String ?? "?")) failed: \(e.message). Done before it: \(done.count)",
        refused: e.refused)
    }
  }
  return done.count == 1 ? done[0] : ["done": done]
}

/// The fields this run put a secret in, for the caller to keep (hands.ts): on standard error, a line
/// of its own, never in what the agent reads.
func emitConcealed() {
  let data = (try? JSONSerialization.data(withJSONObject: ["conceal": newlyConcealed])) ?? Data()
  FileHandle.standardError.write(data)
  FileHandle.standardError.write(Data("\n".utf8))
}

// MARK: Follow

/// What changed, as macOS says it (no look on a clock): the app in front, its focused window and
/// that window's title, the screen locked or asleep, input after an idle spell or none for idleAfter
/// seconds, the prompters' windows, the power source. Changes within a quarter second go as one line,
/// {"what": [kinds]}.
final class Follower {
  let idleAfter: Double
  var kinds = Set<String>()
  var flush: Timer?
  var front: (pid: pid_t, observer: AXObserver)?
  var window: AXUIElement?
  var prompting: [pid_t: AXObserver] = [:]
  var idleAt: Timer?
  var input: Any?

  init(idleAfter: Double) { self.idleAfter = idleAfter }

  func poke(_ kind: String) {
    kinds.insert(kind)
    if flush != nil { return }
    flush = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: false) { [unowned self] _ in
      self.flush = nil
      emit(["what": self.kinds.sorted()])
      self.kinds.removeAll()
    }
  }

  func observe(_ pid: pid_t, _ notes: [String], _ on: AXUIElement) -> AXObserver? {
    var made: AXObserver?
    let callback: AXObserverCallback = { _, element, note, _ in follower?.noted(element, note as String) }
    guard AXObserverCreate(pid, callback, &made) == .success, let o = made else { return nil }
    for n in notes { AXObserverAddNotification(o, on, n as CFString, nil) }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode)
    return o
  }

  func drop(_ o: AXObserver) {
    CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(o), .defaultMode)
  }

  func noted(_ element: AXUIElement, _ note: String) {
    switch note {
    case kAXFocusedWindowChangedNotification:
      watchWindow()
      poke("window")
    case kAXTitleChangedNotification: poke("title")
    default: poke("prompts")
    }
  }

  /// The front app's focus and its focused window's title, followed while Accessibility allows.
  func followFront() {
    guard AXIsProcessTrusted(), let app = NSWorkspace.shared.frontmostApplication else { return }
    let pid = app.processIdentifier
    if front?.pid == pid { return }
    if let f = front { drop(f.observer) }
    front = nil
    window = nil
    let root = AXUIElementCreateApplication(pid)
    guard let o = observe(pid, [kAXFocusedWindowChangedNotification], root) else { return }
    front = (pid, o)
    watchWindow()
  }

  func watchWindow() {
    guard let f = front else { return }
    if let w = window { AXObserverRemoveNotification(f.observer, w, kAXTitleChangedNotification as CFString) }
    window = nil
    guard let raw = attribute(AXUIElementCreateApplication(f.pid), "AXFocusedWindow") else { return }
    let w = raw as! AXUIElement
    AXObserverAddNotification(f.observer, w, kAXTitleChangedNotification as CFString, nil)
    window = w
  }

  func isPrompter(_ app: NSRunningApplication) -> Bool {
    prompters.contains(app.localizedName ?? "") || prompters.contains(app.executableURL?.lastPathComponent ?? "")
  }

  /// Each prompter's windows coming and going.
  func followPrompters() {
    guard AXIsProcessTrusted() else { return }
    let live = NSWorkspace.shared.runningApplications.filter(isPrompter)
    let pids = Set(live.map(\.processIdentifier))
    for (pid, o) in prompting where !pids.contains(pid) {
      drop(o)
      prompting[pid] = nil
    }
    for app in live where prompting[app.processIdentifier] == nil {
      let pid = app.processIdentifier
      let notes = [kAXWindowCreatedNotification, kAXUIElementDestroyedNotification]
      if let o = observe(pid, notes, AXUIElementCreateApplication(pid)) { prompting[pid] = o }
    }
  }

  /// Idle: a deadline at the last input plus idleAfter, re-armed from the input's own clock; once
  /// idle, the first input ends it.
  func armIdle() {
    idleAt?.invalidate()
    idleAt = nil
    let idle = idleSeconds()
    if idle < idleAfter {
      idleAt = Timer.scheduledTimer(withTimeInterval: idleAfter - idle + 0.5, repeats: false) { [unowned self] _ in self.armIdle() }
      return
    }
    poke("idle")
    if input != nil { return }
    let kinds: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel, .flagsChanged]
    input = NSEvent.addGlobalMonitorForEvents(matching: kinds) { [unowned self] _ in
      if let m = self.input { NSEvent.removeMonitor(m) }
      self.input = nil
      self.poke("input")
      self.armIdle()
    }
  }

  func start() {
    let ws = NSWorkspace.shared.notificationCenter
    let on = { (name: Notification.Name, center: NotificationCenter, act: @escaping () -> Void) in
      _ = center.addObserver(forName: name, object: nil, queue: .main) { _ in act() }
    }
    on(NSWorkspace.didActivateApplicationNotification, ws) { [unowned self] in
      self.followFront()
      self.poke("front")
    }
    for name in [NSWorkspace.didLaunchApplicationNotification, NSWorkspace.didTerminateApplicationNotification] {
      on(name, ws) { [unowned self] in
        let before = self.prompting.count
        self.followPrompters()
        if self.prompting.count != before { self.poke("prompts") }
      }
    }
    on(NSWorkspace.didWakeNotification, ws) { [unowned self] in
      self.armIdle()
      self.poke("wake")
    }
    for name in [NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification,
                 NSWorkspace.sessionDidBecomeActiveNotification, NSWorkspace.sessionDidResignActiveNotification,
                 NSWorkspace.activeSpaceDidChangeNotification] {
      on(name, ws) { [unowned self] in
        self.armIdle()
        self.poke("session")
      }
    }
    for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
      on(Notification.Name(name), DistributedNotificationCenter.default()) { [unowned self] in self.poke("lock") }
    }
    // Accessibility granted or taken: what can be followed changes with it.
    on(Notification.Name("com.apple.accessibility.api"), DistributedNotificationCenter.default()) { [unowned self] in
      self.front = nil
      self.followFront()
      self.followPrompters()
      self.poke("access")
    }
    if let source = IOPSNotificationCreateRunLoopSource({ _ in follower?.poke("power") }, nil) {
      CFRunLoopAddSource(CFRunLoopGetMain(), source.takeRetainedValue(), .defaultMode)
    }
    followFront()
    followPrompters()
    armIdle()
  }
}

var follower: Follower?

/// Runs until its standard input closes (the extension that started it gone).
func follow(_ idleAfter: Double) -> Never {
  let app = NSApplication.shared
  app.setActivationPolicy(.prohibited)
  let f = Follower(idleAfter: idleAfter)
  follower = f
  f.start()
  FileHandle.standardInput.readabilityHandler = { h in
    if h.availableData.isEmpty { exit(0) }
  }
  emit(["what": ["start"]])
  app.run()
  exit(0)
}

let argv = CommandLine.arguments
let op = argv.count > 1 ? argv[1] : ""
let args = argv.count > 2 ? (try? JSONSerialization.jsonObject(with: Data(argv[2].utf8))) as? [String: Any] ?? [:] : [:]
concealedFields = Set(args["conceal"] as? [String] ?? [])
do {
  switch op {
  case "glance": emit(glance())
  case "follow": follow(args["idle"] as? Double ?? 120)
  case "focused": emit(focused(pid_t(args["pid"] as? Int ?? 0)))
  case "ui": emit(try ui(args))
  case "windows": emit(windows(args["pid"] as? Int ?? 0))
  case "prompts": emit(prompts(args["dismiss"] as? Bool ?? false))
  case "open-screen":
    try openScreen()
    emit(["locked": locked()])
  case "lock":
    emit(["locked": locked(), "password": passwordSetting() ?? NSNull()])
  case "access":
    emit(["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()])
  default: throw refuse("ops: glance, follow, focused, ui, windows, prompts, open-screen, lock, access")
  }
} catch let e as Failure {
  var said: [String: Any] = ["error": e.message]
  if e.refused { said["refused"] = true }
  emit(said)
  exit(1)
}
`
