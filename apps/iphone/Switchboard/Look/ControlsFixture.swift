#if DEBUG
  import SwiftUI

  /// The keys and controls one under another at launch with no core: `-controlsFixture YES`;
  /// `-controlsScheme dark` for dark.
  struct ControlsFixture: View {
    @State private var tab = 0

    var body: some View {
      ScrollView {
        half(UserDefaults.standard.string(forKey: "controlsScheme") == "dark" ? .dark : .light)
      }
      .background(SIS.paper)
      .environment(\.colorScheme, UserDefaults.standard.string(forKey: "controlsScheme") == "dark" ? .dark : .light)
    }

    private func half(_ scheme: ColorScheme) -> some View {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 12) {
          Button("Undo") {}.buttonStyle(KeyStyle())
          Button("Send") {}.buttonStyle(KeyStyle(go: true))
          Button("Send") {}.buttonStyle(KeyStyle(go: true)).disabled(true)
        }
        #if !BEFORE
          // Held down, as a finger holds them.
          HStack(spacing: 12) {
            Text("Undo").font(SIS.text(13, weight: .medium)).foregroundStyle(SIS.ink).offset(y: SIS.sink)
              .padding(.horizontal, 12).frame(height: SIS.key).background(KeyFace(pressed: true))
            Text("Send").font(SIS.text(13, weight: .semibold)).foregroundStyle(.white).offset(y: 1.5)
              .padding(.horizontal, 14).frame(height: SIS.key).background(KeyFace(go: true, pressed: true))
            MachinedTrack(fraction: 0.42, pressed: true).frame(height: 30)
          }
        #endif
        Segments(titles: ["Automatic", "Manual"], chosen: $tab)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 16)
      .padding(.top, 8)
      .frame(maxWidth: .infinity, alignment: .topLeading)
      .background(SIS.paper)
      .environment(\.colorScheme, scheme)
    }
  }
#endif
