import SwiftUI
@main struct SwitchboardApp: App {
  var body: some Scene { WindowGroup { Walk().preferredColorScheme(.dark) } }
}
struct Walk: View {
  @State private var states: [Int: Reactions] = [:]
  @State private var target: Int?
  @State private var count = 0
  func pick(_ i:Int,_ r:Reaction) {
    count += 1
    states[i] = Reactions(user:states[i]?.user == r ? nil : r)
  }
  var body: some View {
    VStack(spacing:40) {
      Text("Actions: \(count)")
      Said(agent:true,ink:.blue,text:"One message",reactions:states[0] ?? Reactions(),onReact:{pick(0,$0)},onEmoji:{target=0},onReply:{count += 1})
      Said(agent:true,ink:.blue,text:"First line\n\nSecond line",onReact:{_ in count += 200},onWords:{words,_,_ in count += words == "First line" ? 1 : 100})
      Attached(attachments:[Attachment(blob:"", name:"Notes.txt",type:"text/plain",size:8)],right:false,tapbacks:FileTapbacks(reactions:[0:states[1] ?? Reactions()],ink:.blue,react:{pick($0+1,$1)},emoji:{target=$0+1}))
      Text("Video tile").padding().background(.gray).modifier(FileBadges(tapback:FileTapback(reactions:states[2] ?? Reactions(),ink:.blue,react:{pick(2,$0)},emoji:{target=2}),right:false,menu:true))
      if target != nil {
        EmojiField(open: Binding(get:{target != nil},set:{if !$0 {target=nil}})){r in if let t=target {pick(t,r)}}.frame(width:1,height:1)
      }
    }.padding()
  }
}
