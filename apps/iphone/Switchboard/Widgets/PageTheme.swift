import SwiftUI
import UIKit

/// A page the agent made (the core's gateway/src/page.ts) in the phone's theme: SIS's colors as the
/// page's variables, dark as the app is (desktop's widgets/page-theme.ts does the same from its
/// own tokens).
enum PageTheme {
  /// The style a page keeps its theme in (THEME_ID in the core).
  private static let style = /<style id="switch-theme">[^<]*<\/style>/

  /// A page with the phone's theme in place of the one it carries; anything else as it is.
  static func themed(_ page: String) -> String {
    page.replacing(style, maxReplacements: 1) { _ in "<style id=\"switch-theme\">\(css(dark: true))</style>" }
  }

  /// Words in HTML as a page in the house's type and colors.
  static func page(_ html: String, dark: Bool) -> String {
    """
    <!doctype html><html><head><meta charset="utf-8"><style id="switch-theme">\(css(dark: dark))</style><style>
    html,body{margin:0;background:transparent}
    body{font:\(Int((SIS.Size.body * SIS.scale).rounded()))px/1.4 var(--font-sans);color:var(--color-ink);overflow-wrap:break-word;-webkit-text-size-adjust:none}
    body>:first-child{margin-top:0}body>:last-child{margin-bottom:0}
    a{color:inherit;text-decoration-color:var(--color-ink3)}
    code,pre{font-family:var(--font-mono);font-size:.92em}pre{overflow-x:auto}
    img,video,svg{max-width:100%}hr{border:0;border-top:1px solid var(--color-line-1)}
    table{border-collapse:collapse}td,th{padding:4px 8px;border-bottom:.5px solid var(--color-line-2);text-align:left}
    </style></head><body>\(html)</body></html>
    """
  }

  private static func css(dark isDark: Bool) -> String {
    let dark = UITraitCollection(userInterfaceStyle: isDark ? .dark : .light)
    func hex(_ color: Color) -> String {
      var (r, g, b, a): (CGFloat, CGFloat, CGFloat, CGFloat) = (0, 0, 0, 0)
      UIColor(color).resolvedColor(with: dark).getRed(&r, green: &g, blue: &b, alpha: &a)
      return String(format: "#%02x%02x%02x", Int(r * 255), Int(g * 255), Int(b * 255))
    }
    let colors: [(String, Color)] =
      [
        ("bg", SIS.paper), ("line-1", SIS.rule), ("line-2", SIS.hair), ("ink", SIS.ink), ("ink2", SIS.ink2),
        ("ink3", SIS.ink3), ("go", SIS.Key.goTop), ("yellow", SIS.needs), ("orange", SIS.running), ("red", SIS.stopped),
      ] + SIS.series.enumerated().map { ("series-\($0.offset + 1)", $0.element) }
    let fonts = [
      "--font-sans:-apple-system, \"SF Pro Text\", \"Helvetica Neue\", sans-serif;",
      "--font-mono:ui-monospace, \"SF Mono\", Menlo, monospace;",
      "--font-sign:\"DIN Condensed\", \"DINCondensed-Bold\", sans-serif;",
    ]
    return ":root{color-scheme:\(isDark ? "dark" : "light");" + colors.map { "--color-\($0.0):\(hex($0.1));" }.joined() + fonts.joined() + "}"
  }
}
