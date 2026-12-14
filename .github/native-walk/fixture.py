from pathlib import Path as P
s=P('src/main.rs').read_text()
s=s[:s.index('    // `--dictation`')] + '''    let application = gpui_platform::application().with_assets(Assets);
    application.run(move |cx: &mut App| {
        ui_sdk::init("audit", cx);
''' + s[s.index('        let (tx, rx) = futures::channel::mpsc::unbounded();'):]
s=s[:s.index('        cx.spawn(async move |cx| {')]+s[s.index('        reading::init(cx);'):]
s=s.replace('        own::sweep();','').replace('        platform::opened(window, cx);','').replace('        cx.activate(true);','').replace('        let bounds = platform::lifecycle::first_frame(cx);','        let bounds = gpui::Bounds::new(point(px(0.), px(0.)), size(px(1240.), px(860.)));').replace('                window_bounds:', '                show: false, focus: false, window_bounds:')
s=s.replace('mod net;', '#[path="audit_net.rs"] mod net;')
net=P('src/net.rs').read_text().replace('        rt.spawn(run(rx, ui, net.clone()));','''        drop(rx);
        assert!(outbox::quiet());
        let snapshot=json!({"spaces":[{"id":"work","name":"Studio","parent":"home"}],
        "warm":[{"space":"work","seq":2}],
        "actions":[{"id":"review","space":"home","body":"Choose a color","title":"Choose a print","kind":"question","options":["Blue","Red"],"at":1}],
        "chats":[{"space":"home","lines":[{"seq":1,"home":"home","who":"agent","text":"Which print should we use?"},{"seq":2,"home":"home","who":"user","text":"Show me both colors."},{"seq":3,"home":"home","who":"agent","text":"Ocean blue or deep red?"}]}]});
        ui.unbounded_send(Incoming::Authed).unwrap();
        ui.unbounded_send(Incoming::Link(Link::Open)).unwrap();
        ui.unbounded_send(Incoming::Snapshot(Box::new(Snapshot::of(3,&snapshot)))).unwrap();''').replace('        let message = json!({ "type": "page",','''        if name=="find" {
            let result=if args.get("space").is_some(){json!([1,3])}else{json!([{"kind":"message","id":"3","seq":3,"space":"home","line":"Ocean blue or deep red?"}])};
            let _=reply.send(Ok(result));
            return rx;
        }
        let message = json!({ "type": "page",''')
net=net[:net.index('pub fn held_snapshot()')]+'''pub fn held_snapshot() -> Option<Snapshot> { None }
'''+net[net.index('#[cfg(test)]',net.index('pub fn held_snapshot()')):]
assert 'rt.spawn(run(rx' not in net and 'platform::start(cx)' not in s
P('src/audit_net.rs').write_text(net)
P('src/audit_probe.rs').write_text(s)
s=s.replace('        reading::init(cx);','''        assert!(outbox::quiet());
        platform::windows::init(cx);
        platform::files::init(cx);
        platform::dictation::init(cx);
        platform::update::start(cx);
        reading::init(cx);''')
P('src/audit_probe.rs').write_text(s)
# Keep the run inside GPUI. Do not ask the OS to capture any window.
p=P('src/shot.rs')
s=p.read_text()
s=s[:s.index("        // The desktop extension's screenshot")]+s[s.index('        if std::env::var("SWITCH_GPUI_QUIT")'):]
s=s.replace('            let mut shoot = window;', '            let mut shoot = window;')
s=s.replace('                    window.render_to_image()', '''                    let state = crate::shell::Shell::entity(cx);
                    let shell = state.read(cx);
                    eprintln!("STATE page={page:?} palette={} search={:?} match={:?}",shell.finding,shell.searching_in,shell.find_seq);
                    window.render_to_image()''',1)
p.write_text(s)
import json
p=P("src/audit_net.rs")
s=p.read_text()
a=s.index("let snapshot=json!(")
b=s.index("ui.unbounded_send(Incoming::Authed)",a)
post="The blue print works better with a warm white border."
line=lambda seq,who,text,**more:dict(seq=seq,home="home",who=who,text=text,revision=seq,**more)
lines=[
 line(1,"user","Which print would you frame?"),
 line(2,"agent",post,backlinks=[dict(seq=3,space="home",parent=1),dict(seq=4,space="home",parent=1),dict(seq=8,space="work",parent=0)]),
 line(3,"user","How wide should the border be?",replyTo=[dict(kind="message",seq=2,text=post,parent=True)]),
 line(4,"agent","Two inches on each side. That leaves room for the signature.",replyTo=[dict(kind="message",seq=2,text=post,parent=True)]),
 line(5,"user","Let's go with this one.\nKeep the frame natural oak.",replyTo=[dict(kind="quote",seq=2,text="The blue print",start=0,end=14,revision=2,at=24,sourceSpace="home")]),
 line(6,"agent","Natural oak it is. Do you want the same finish for the smaller prints?")]
snapshot=dict(spaces=[dict(id="work",name="Studio",parent="home")],warm=[dict(space="work",seq=8)],chats=[dict(space="home",lines=lines),dict(space="work",lines=[dict(seq=8,home="work",who="user",text="Frame options",replyTo=[dict(kind="message",seq=2,text=post,at=0)])])])
p.write_text(s[:a]+"let snapshot=json!("+json.dumps(snapshot)+");\n        "+s[b:].replace("Snapshot::of(3,", "Snapshot::of(8,"))
p=P("src/shot.rs")
s=p.read_text().replace('            let mut shoot = window;', '''            if page == "main" {
                cx.update(|cx| {
                    let line = model(cx).read(cx).brain.find_line(2).unwrap();
                    let mut root = crate::brain::Reply::whole(&line);
                    root.set_parent(true);
                    crate::shell::Shell::update(cx, |s| s.discussion = Some(("home".into(), root)));
                });
            }
            let mut shoot = window;''')
p.write_text(s)
