import SwiftUI

/// A task's feed of updates, newest at the top (desktop's feed.rs): each its line and its time, then
/// what shows it at the page's whole width: pictures edge to edge, a tap opening them in Quick Look,
/// a slider for a sequence, videos and models, or a widget as a chat draws it.
struct TaskFeed: View {
  let phone: Phone
  let posts: [Post]

  var body: some View {
    ScrollView {
      LazyVStack(spacing: 0) {
        let older = posts.contains { Self.day($0.time) != nil }
        ForEach(Array(posts.enumerated()), id: \.element.id) { i, p in
          // Each day named once over its posts; today too when an older one is here.
          if let day = Self.day(p.time) ?? (older ? "Today" : nil), i == 0 || Self.day(posts[i - 1].time) != Self.day(p.time) {
            Text(day).font(SIS.text(12)).foregroundStyle(SIS.ink3)
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(.horizontal, SIS.inset).padding(.top, 14).padding(.bottom, 5)
              .overlay(alignment: .bottom) { Rectangle().fill(SIS.rule).frame(height: SIS.line) }
          }
          VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 16) {
              Text(p.text).font(SIS.text(15)).foregroundStyle(SIS.ink).frame(maxWidth: .infinity, alignment: .leading)
              Text(Self.when(p.time)).font(SIS.text(12)).foregroundStyle(SIS.ink3)
            }
            .padding(.horizontal, SIS.inset)
            .padding(.top, 12)
            .padding(.bottom, p.attachments.isEmpty && p.widget == nil ? 14 : 10)
            Shows(phone: phone, post: p)
          }
          .overlay(alignment: .bottom) { Rectangle().fill(SIS.rule).frame(height: SIS.line) }
        }
      }
    }
    .background(SIS.paper)
  }

  /// A post's time; its day is over it (`day`).
  static func when(_ ms: Double) -> String {
    Date(timeIntervalSince1970: ms / 1000).formatted(date: .omitted, time: .shortened)
  }

  /// A day before today: "Nov 30" (the year when not this one); today none.
  static func day(_ ms: Double) -> String? {
    let date = Date(timeIntervalSince1970: ms / 1000)
    if Calendar.current.isDateInToday(date) { return nil }
    let thisYear = Calendar.current.isDate(date, equalTo: Date(), toGranularity: .year)
    return thisYear ? date.formatted(.dateTime.month(.abbreviated).day()) : date.formatted(.dateTime.year().month(.abbreviated).day())
  }
}

/// What an update shows: its pictures one under another edge to edge, or its gallery's slider; the
/// rest as a chat has them; its widget.
private struct Shows: View {
  let phone: Phone
  let post: Post

  var body: some View {
    let media = post.attachments.filter { [.image, .video, .model].contains($0.kind) }
    if post.slider && media.count > 1 {
      // One at a time edge to edge, as a widget's cell has it.
      Gallery(items: media.map { GalleryItem(picture: Picture(attachment: $0)) }, slider: true, cell: true, dims: true)
    } else {
      let pictures = post.attachments.filter { $0.kind == .image }
      let models = post.attachments.filter { $0.kind == .model }
      let rest = post.attachments.filter { $0.kind != .image && $0.kind != .model }
      VStack(spacing: SIS.hairWidth) {
        ForEach(pictures, id: \.blob) { a in FeedPicture(attachment: a) }
        ForEach(models, id: \.blob) { a in ModelView(attachment: a, feed: true) }
      }
      .background(SIS.hair)
      if !rest.isEmpty {
        Attached(attachments: rest, right: false, inset: false).padding(.horizontal, SIS.inset).padding(.vertical, 12)
      }
    }
    if let w = post.widget {
      // Its rules the page's width, as in a chat.
      ChatWidget(phone: phone, shown: w, seq: post.seq).padding(.horizontal, SIS.inset)
    }
  }
}

/// A picture at the page's width and its own shape, opening in Quick Look. A small one (a slicer's
/// preview) is drawn at most two points a pixel, centred, not blurred to the page's width.
private struct FeedPicture: View {
  let attachment: Attachment
  @State private var ratio: CGFloat?
  @State private var pixels: CGFloat?

  var body: some View {
    RemoteImage(url: Blobs.source(attachment), key: Drawn.key(attachment), bare: true, fits: true, shaped: { size in
      // No taller than it is wide.
      ratio = min(max(size.width / max(size.height, 1), 1), 3)
      pixels = size.width
    }, most: 440, trims: true)
    .aspectRatio(ratio ?? 4 / 3, contentMode: .fit)
    // Dimmed a step on the dark page, as on desktop, so a white render doesn't outshine its words.
    .opacity(0.8)
    .frame(maxWidth: pixels.map { $0 * 2 } ?? .infinity)
    .frame(maxWidth: .infinity)
    .background(ratio == nil ? SIS.wash : .clear)
    .modifier(Opens(attachment: attachment))
  }
}
