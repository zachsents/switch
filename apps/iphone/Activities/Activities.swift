import ActivityKit
import SwiftUI
import WidgetKit

/// Switchboard's widget extension: the agent's Live Activities (Shared/SwitchActivity.swift), in
/// the app's look on the lock screen's dark. Three templates: progress (a bar), countdown (the time
/// left, big) and status (a line that changes). Its views are in Views.swift. The Dynamic Island's
/// compact sides are what a Mac shows in its menu bar for the iPhone's activities, in a smaller
/// slot: each is a square that fits what it's given, never text that a narrow slot clips.
@main
struct Activities: WidgetBundle {
  var body: some Widget {
    SwitchLiveActivity()
  }
}

struct SwitchLiveActivity: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: SwitchActivity.self) { context in
      LockScreen(attributes: context.attributes, state: context.state)
        .activityBackgroundTint(Look.ground)
        .activitySystemActionForegroundColor(.white)
        .widgetURL(Look.link(context.attributes))
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          ExpandedLeading(attributes: context.attributes)
        }
        DynamicIslandExpandedRegion(.trailing) {
          ExpandedTrailing(state: context.state)
        }
        DynamicIslandExpandedRegion(.bottom) {
          ExpandedBottom(attributes: context.attributes, state: context.state)
        }
      } compactLeading: {
        CompactLeading(attributes: context.attributes)
      } compactTrailing: {
        CompactTrailing(attributes: context.attributes, state: context.state)
      } minimal: {
        Minimal(attributes: context.attributes)
      }
      .widgetURL(Look.link(context.attributes))
      .keylineTint(Look.ink(context.attributes))
    }
  }
}
