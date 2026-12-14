from pathlib import Path as P
s=P('src/main.rs').read_text()
s=s[:s.index('    // `--dictation`')] + '''    let application = gpui_platform::application().with_assets(Assets);
    application.run(move |cx: &mut App| {
        ui_sdk::init("audit", cx);
        install_hooks();
''' + s[s.index('        let (tx, rx) = futures::channel::mpsc::unbounded();'):]
s=s[:s.index('        cx.spawn(async move |cx| {')]+s[s.index('        reading::init(cx);'):]
s=s.replace('        own::sweep();','').replace('        platform::opened(window, cx);','').replace('        cx.activate(true);','').replace('        let bounds = platform::lifecycle::first_frame(cx);','        let bounds = gpui::Bounds::new(point(px(0.), px(0.)), size(px(1240.), px(860.)));').replace('                window_bounds:', '                show: false, focus: false, window_bounds:')
s=s.replace('mod net;', '#[path="audit_net.rs"] mod net;')
net=P('src/net.rs').read_text().replace('        rt.spawn(run(rx, ui, net.clone()));','''        drop(rx);
        assert!(outbox::quiet());
        let mut snapshot=json!({"spaces":[{"id":"work","name":"Studio","parent":"home"}],
        "threads":[{"id":"task-example","parent":"space:home","title":"Sample work","status":"running","opened":3,"home":"home","stage":"drawing"}],
        "warm":[{"space":"work","seq":2}],
        "actions":[{"id":"review","space":"home","body":"Choose a color","title":"Choose a print","kind":"question","options":["Blue","Red"],"at":1}],
        "chats":[{"space":"work","lines":[{"seq":4,"home":"work","who":"agent","text":"","attachments":[{"blob":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","name":"Notes.txt","type":"text/plain","size":8}]}]},{"space":"home","lines":[{"seq":1,"home":"home","who":"agent","text":"Which print should we use?"},{"seq":2,"home":"home","who":"user","text":"Show me both colors."},{"seq":3,"home":"home","who":"agent","text":"Ocean blue or deep red?"}]}]});
        if std::env::var("SWITCH_GPUI_SHOT").unwrap().ends_with("/history") {
            snapshot["chats"][1]["lines"]=json!((1..=95).map(|i| json!({"home":"home","who":"agent","text":format!("Sample line {i}"),"seq":i})).collect::<Vec<_>>());
        }
        ui.unbounded_send(Incoming::Authed).unwrap();
        ui.unbounded_send(Incoming::Link(Link::Open)).unwrap();
        ui.unbounded_send(Incoming::Snapshot(Box::new(Snapshot::of(95,&snapshot)))).unwrap();''').replace('        let message = json!({ "type": "page",','''        if name=="thread" {
            let _=reply.send(Ok(json!({"items":[],"more":false})));
            return rx;
        }
        if name=="find" {
            let result=if args["query"].as_str().unwrap_or("").ends_with("re"){json!([])}else if args.get("space").is_some(){json!([1,3])}else{json!([{"kind":"message","id":"3","seq":3,"space":"home","line":"Ocean blue or deep red?"}])};
            let _=reply.send(Ok(result));
            return rx;
        }
        let message = json!({ "type": "page",''')
net=net[:net.index('pub fn held_snapshot()')]+'''pub fn held_snapshot() -> Option<Snapshot> { None }
'''+net[net.index('#[cfg(test)]',net.index('pub fn held_snapshot()')):]
assert 'rt.spawn(run(rx' not in net and 'platform::start(cx)' not in s
i=net.index('        if outbox::quiet() {',net.index('pub fn command(&self'))
net=net[:i]+'''        if command=="thread.steer" {
            eprintln!("WALK rejected {}",payload);
            self.callers.lock().unwrap().insert(id.clone(),reply);
            outbox::keep(outbox::Entry::command(id.clone(),command,payload));
            answered(self,&|_|{}, &mut HashMap::new(), "rejected", &json!({"id":id,"reason":"Offline fixture"}));
            assert!(!outbox::is_kept(&id));
            let recovered=outbox::draft("thread:task-example").unwrap();
            eprintln!("WALK recovered {}", recovered.text);
            assert_eq!(recovered.text,"ink");
            return rx;
        }
'''+net[i:]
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
# A hidden window may have no display tick. Ask GPUI to lay it out before dispatching or saving.
s=s.replace('let shot = cx.update_window(shoot, |_, window, _| window.render_to_image());','let shot = cx.update_window(shoot, |_, window, cx| { window.refresh(); window.draw(cx).clear(cx); window.render_to_image() });')
s=s.replace('                    let state = crate::shell::Shell::entity(cx);','                    window.refresh(); window.draw(cx).clear(cx);\n                    let state = crate::shell::Shell::entity(cx);')
s=s.replace('if click || hover {','if click || hover {\n                        window.refresh(); window.draw(cx).clear(cx);')
p.write_text(s)
for name,events in [('tapback',['open','pick','shut','escape']),('asks/card',['hold','undo','go','send_reply'])]:
    f=P('src/'+name+'.rs')
    src=f.read_text()
    for event in events:
        key='fn '+event+'(&mut self,'
        pos=src.index('{',src.index(key))+1
        src=src[:pos]+'\n        eprintln!("WALK '+name+':'+event+'");'+src[pos:]
    f.write_text(src)
p=P('src/shot.rs')
s=p.read_text().replace('let click = page.starts_with("click:")','let click = page.starts_with("right:") || page.starts_with("click:")').replace('page.strip_prefix("click:").or_else(|| page.strip_prefix("dbl:"))','page.strip_prefix("click:").or_else(|| page.strip_prefix("right:")).or_else(|| page.strip_prefix("dbl:"))').replace('button: gpui::MouseButton::Left, position: at, click_count: n,','button: if page.starts_with("right:") {gpui::MouseButton::Right} else {gpui::MouseButton::Left}, position: at, click_count: n,')
s=s.replace('let shell = state.read(cx);','let shell = state.read(cx); eprintln!("SHORTCUTS {}", shell.shortcuts);')
p.write_text(s)
p=P('src/tapback.rs')
s=p.read_text().replace('WALK tapback:escape");','WALK tapback:escape typed={:?}",self.typed(cx));').replace('WALK tapback:pick");','WALK tapback:pick {:?} mine={:?}",reaction,self.target.as_ref().map(|t| &t.mine));')
p.write_text(s)
p.write_text(s.replace('WALK tapback:open");','WALK tapback:open quote={:?}",target.quote);'))
p=P('src/model.rs')
p.write_text(p.read_text().replace('let answer = self.command("message.react", payload, cx);','eprintln!("WALK reaction {}", payload); let answer = self.command("message.react", payload, cx);'))
p=P('src/shot.rs')
s=p.read_text()
mark='                        let k = gpui::Keystroke::parse(Box::leak(rest.into_boxed_str()))'
assert mark in s
s=s.replace(mark,'''                        if rest == "burst" {
                            for key in ["r","e","enter"] {
                                let k = gpui::Keystroke::parse(key).unwrap();
                                window.dispatch_keystroke(k.clone(), cx);
                                window.dispatch_event(gpui::PlatformInput::KeyUp(gpui::KeyUpEvent { keystroke: k }), cx);
                            }
                            return;
                        }
'''+mark)
p.write_text(s)

p=P('src/tapback.rs')
p.write_text(p.read_text().replace('let k = e.keystroke.key.as_str();','let k = e.keystroke.key.as_str(); eprintln!("WALK key={k} mirrored={:?} live={typed:?} index={}",self.search.read(cx).get_value(),self.lit);'))
p=P('src/chatbox.rs')
s=p.read_text().replace('b.seeded = false;', 'eprintln!("WALK refreshed {p}"); b.seeded = false;')
s=s.replace('self.last_text = d.text.clone();','eprintln!("WALK seed {} {:?}",self.opts.place,d.text); self.last_text = d.text.clone();')
s=s.replace('let caret = self.input.read(cx).field().read(cx).selection_end();','eprintln!("WALK changed {} {:?} -> {:?}",self.opts.place,self.last_text,value); let caret = self.input.read(cx).field().read(cx).selection_end();')
s=s.replace('outbox::set_draft(&self.opts.place, d);','eprintln!("WALK keep {} {:?}",self.opts.place,d.text); outbox::set_draft(&self.opts.place, d);')
s=s.replace('        self.focus_reply(window, cx);','        eprintln!("WALK rendered {} {:?}",self.opts.place,self.text(cx)); self.focus_reply(window, cx);')
p.write_text(s)
for name,prefix in [('find','fn step('),('palette','fn choose(')]:
    p=P('src/'+name+'.rs')
    s=p.read_text()
    pos=s.index('{',s.index(prefix))+1
    p.write_text(s[:pos]+'\n        eprintln!("WALK '+name+' query={:?} field={:?}",self.query(cx),self.input.read(cx).field().read(cx).value());'+s[pos:])
p=P('src/audit_net.rs')
s=p.read_text().replace('        ui.unbounded_send(Incoming::Authed)', '''        snapshot["chats"][0]["lines"]=json!([{"seq":4,"home":"work","who":"agent","widget":{"app":"brain","name":"fixture"}}]);
        ui.unbounded_send(Incoming::Authed)''')
p.write_text(s)
p=P('src/widgets/host.rs')
s=p.read_text()
i=s.index('{',s.index('    pub fn want('))+1
s=s[:i]+'''
        if source.name=="fixture" {
            if !self.surfaces.contains_key(key) {
                let body: Vec<Value> = serde_json::from_str(r#"'''+P('../../.github/ci-tapback/widget.json').read_text()+'''"#).unwrap();
                self.hold(key,&body);
            }
            return;
        }
'''+s[i:]
i=s.index('{',s.index('    pub fn write('))+1
p.write_text(s[:i]+'\n        eprintln!("WRITE {key} {path} {value}");'+s[i:])
