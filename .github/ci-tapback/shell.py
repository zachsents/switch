from pathlib import Path
p=Path("apps/iphone/Switchboard/SwitchboardApp.swift")
s=p.read_text()
s='''import SwiftUI
@main struct SwitchboardApp: App {
  var body: some Scene { WindowGroup { RootView(phone: Phone.shared).preferredColorScheme(.dark) } }
}
'''+s[s.index('enum Route:'):]
s=s[:s.index('    if let credential = Credential.load()')]+'''    let snapshot: JSON = [
      "spaces":[["id":"home","name":"Home"],["id":"studio","name":"Studio","parent":"home"]],
      "warm":[["space":"studio","seq":3]],
      "threads":[["id":"task-example","parent":"space:home","title":"Sample work","status":"running","opened":3,"home":"home","stage":"drawing"]],
      "actions":[["id":"review","space":"home","title":"Pick a color","kind":"question","body":"Sample","options":["Blue","Red"]]],
      "chats":[["space":"home","lines":[["seq":1,"home":"home","who":"agent","text":"First color"],["seq":2,"home":"home","who":"user","time":.number(Date().timeIntervalSince1970*1000),"text":"Second color"]]]]
    ]
    brain.applySnapshot(3, Snapshot(snapshot))
  }

'''+s[s.index('  func active(long:'):]
a=s.index('  func command(_ type:')
s=s[:s.index('{',a)+1]+' throw Sync.Rejected(reason: "Offline fixture") '+s[s.index('\n  }',a):]
a=s.index('  func find(_ query: String, in space:')
s=s[:s.index('{',a)+1]+' query == "color" ? [1,2] : [] '+s[s.index('\n  }',a):]
p.write_text(s)
p=Path('apps/iphone/Switchboard/Views/RootView.swift')
s=p.read_text().replace('if phone.credential == nil {','if !phone.brain.ready {')
p.write_text(s)
# Exercise the outbox's real refusal path. No session, credentials or network.
p=Path('apps/iphone/Switchboard/SwitchboardApp.swift')
s=p.read_text().replace(' throw Sync.Rejected(reason: "Offline fixture") ',' return try await Outbox.shared.send(type, payload) ')
p.write_text(s)
p=Path('apps/iphone/Switchboard/Core/Outbox.swift')
s=p.read_text()
a=s.index('  func now(_ id:')
b=s.index('    } catch let rejected as Sync.Rejected',a)
s=s[:a]+s[a:b].replace('    guard let sync else { throw Sync.Rejected(reason: "No core") }','    let sync = self.sync').replace('      let seq = try await deliver(e, sync)','      guard let sync else { throw Sync.Rejected(reason: "Offline fixture") }\n      let seq = try await deliver(e, sync)')+s[b:]
p.write_text(s)
import json
p=Path('apps/iphone/Switchboard/SwitchboardApp.swift')
s=p.read_text().replace('"chats":[["space":"home"', '"chats":[["space":"home","lines":[["seq":1,"home":"home","who":"agent","text":"","widget":["app":"brain","name":"fixture"]]]],["space":"studio"')
p.write_text(s)
p=Path('apps/iphone/Switchboard/Widgets/WidgetHost.swift')
s=p.read_text()
i=s.index('  private func get(_ path: String) async -> JSON? {')+len('  private func get(_ path: String) async -> JSON? {')
p.write_text(s[:i]+'\n    if path.contains("brain/fixture") { return JSON.parse(Data(#"'+json.dumps(json.loads(Path('.github/ci-tapback/widget.json').read_text()))+'"#.utf8)) }\n'+s[i:])
