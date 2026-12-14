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
      "chats":[["space":"home","lines":[["seq":1,"home":"home","who":"agent","text":"First color"],["seq":2,"home":"home","who":"user","text":"Second color"]]]]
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
