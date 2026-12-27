// The window's half of the protocol, without a screen (Slint's testing backend): a state in, clicks on what it
// shows, the intents out.
use i_slint_backend_testing::ElementHandle;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::io::{Read, Write};
use std::rc::Rc;
use slint::Model;
use uniqlaw_window::{shown_keys, wire, AppWindow, Ui};

fn state(extra: Value) -> String {
    let mut s = json!({
        "view": "app", "computer": "studio", "current": "", "linked": true, "access": "connected", "headerStatus": "Linked",
        "chats": [
            { "id": "", "name": "小默", "preview": "hi", "time": "21:40", "state": "connected" },
            { "id": "k2", "name": "Ops", "preview": "done", "time": "Mon", "unread": 2, "state": "disconnected" }
        ],
        "messages": [ { "key": "1", "kind": "me", "text": "hello" }, { "key": "2", "kind": "agent", "text": "**hi** there" } ],
        "links": [ { "id": "", "name": "小默", "address": "http://a" }, { "id": "k2", "name": "Ops", "address": "http://b" } ]
    });
    if let (Value::Object(base), Value::Object(more)) = (&mut s, extra) { for (k, v) in more { base.insert(k, v); } }
    json!({ "t": "state", "state": s }).to_string()
}

/// The controls labelled so (a text's own words count as its label too: those are left out).
fn controls(w: &AppWindow, label: &str) -> Vec<ElementHandle> {
    ElementHandle::find_by_accessible_label(w, label).filter(|e| e.accessible_role() != Some(i_slint_backend_testing::AccessibleRole::Text)).collect()
}

fn click(w: &AppWindow, label: &str) {
    let found = controls(w, label);
    assert!(!found.is_empty(), "nothing labelled {label:?}");
    found[0].invoke_accessible_default_action();
}

fn exists(w: &AppWindow, label: &str) -> bool { !controls(w, label).is_empty() }

/// A real mouse click at the middle of the control labelled so (not its accessible action).
fn mouse_click(w: &AppWindow, label: &str) {
    let found = controls(w, label);
    assert!(!found.is_empty(), "nothing labelled {label:?}");
    let (p, s) = (found[0].absolute_position(), found[0].size());
    mouse_click_at(w, p.x + s.width / 2., p.y + s.height / 2.);
}

fn mouse_click_at(w: &AppWindow, x: f32, y: f32) {
    use slint::platform::{PointerEventButton, WindowEvent};
    use slint::ComponentHandle;
    let position = slint::LogicalPosition::new(x, y);
    w.window().dispatch_event(WindowEvent::PointerMoved { position });
    w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
    w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
}

/// Keys typed on the keyboard, to whatever has the focus.
fn type_text(w: &AppWindow, text: &str) {
    use slint::platform::WindowEvent;
    use slint::ComponentHandle;
    for c in text.chars() {
        w.window().dispatch_event(WindowEvent::KeyPressed { text: c.to_string().into() });
        w.window().dispatch_event(WindowEvent::KeyReleased { text: c.to_string().into() });
    }
}

fn key_combo(w: &AppWindow, modifier: slint::platform::Key, key: &str) {
    use slint::platform::WindowEvent;
    use slint::ComponentHandle;
    let m: slint::SharedString = modifier.into();
    w.window().dispatch_event(WindowEvent::KeyPressed { text: m.clone() });
    w.window().dispatch_event(WindowEvent::KeyPressed { text: key.into() });
    w.window().dispatch_event(WindowEvent::KeyReleased { text: key.into() });
    w.window().dispatch_event(WindowEvent::KeyReleased { text: m });
}

/// Press at one point, move, release at another.
fn mouse_drag(w: &AppWindow, from: (f32, f32), to: (f32, f32)) {
    use slint::platform::{PointerEventButton, WindowEvent};
    use slint::ComponentHandle;
    let (a, b) = (slint::LogicalPosition::new(from.0, from.1), slint::LogicalPosition::new(to.0, to.1));
    w.window().dispatch_event(WindowEvent::PointerMoved { position: a });
    w.window().dispatch_event(WindowEvent::PointerPressed { position: a, button: PointerEventButton::Left });
    for i in 1..=4 {
        let t = i as f32 / 4.;
        w.window().dispatch_event(WindowEvent::PointerMoved { position: slint::LogicalPosition::new(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t) });
    }
    w.window().dispatch_event(WindowEvent::PointerReleased { position: b, button: PointerEventButton::Left });
}

// One test: the testing backend is per process.
#[test]
fn window_protocol() {
    i_slint_backend_testing::init_no_event_loop();
    let ui = Ui::new(AppWindow::new().unwrap());
    let got: Rc<RefCell<Vec<Value>>> = Rc::default();
    let sink = got.clone();
    wire(&ui, Rc::new(move |v| sink.borrow_mut().push(v)));
    let take = || std::mem::take(&mut *got.borrow_mut());
    let w = &ui.window;
    use slint::ComponentHandle;
    w.window().set_size(slint::LogicalSize::new(1000., 700.));
    w.show().unwrap();

    ui.command(&state(json!({}))).unwrap();
    assert_eq!(shown_keys(&ui), ["1", "2"]);
    assert_eq!(w.get_chat().name, "小默");

    // A message's words: a table is a grid of cells, a click on a link asks the app to open it, a click on a piece
    // of code copies it ("Copied" shows) and asks for nothing.
    let text_of = |label: &str| ElementHandle::find_by_accessible_label(w, label).find(|e| e.accessible_role() == Some(i_slint_backend_testing::AccessibleRole::Text)).unwrap_or_else(|| panic!("no words {label:?}"));
    ui.command(&state(json!({ "messages": [
        { "key": "1", "kind": "agent", "text": "https://example.com/a?b=1 is the page" },
        { "key": "2", "kind": "agent", "text": "`ls -la`" },
        { "key": "3", "kind": "agent", "text": "Results:\n| Name | Link |\n|:-|-:|\n| `cargo test` | https://example.com/t |\n| second | row |\nDone." },
    ] }))).unwrap();
    for cell in ["Name", "Link", "`cargo test`", "https://example.com/t", "second", "row"] { text_of(cell); }
    // The words around the table are words still, and the table's own lines are not drawn as words.
    text_of("Results:");
    text_of("Done.");
    assert!(ElementHandle::find_by_accessible_label(w, "|:-|-:|").next().is_none());
    assert!(ElementHandle::find_by_accessible_label(w, "Name\tLink\n`cargo test`\thttps://example.com/t\nsecond\trow").any(|e| e.accessible_role() == Some(i_slint_backend_testing::AccessibleRole::Table)));
    let link = text_of("https://example.com/a?b=1 is the page");
    let (p, sz) = (link.absolute_position(), link.size());
    mouse_click_at(w, p.x + 30., p.y + sz.height / 2.);
    assert_eq!(take(), [json!({ "t": "openUrl", "url": "https://example.com/a?b=1" })]);
    // Past the address: words, nothing to open.
    mouse_click_at(w, p.x + sz.width - 4., p.y + sz.height / 2.);
    assert_eq!(take(), [] as [Value; 0]);
    let cell = text_of("https://example.com/t");
    let (p, sz) = (cell.absolute_position(), cell.size());
    mouse_click_at(w, p.x + sz.width / 2., p.y + sz.height / 2.);
    assert_eq!(take(), [json!({ "t": "openUrl", "url": "https://example.com/t" })]);
    assert!(!w.get_copied_shown());
    let code = text_of("`ls -la`");
    let (p, sz) = (code.absolute_position(), code.size());
    mouse_click_at(w, p.x + 20., p.y + sz.height / 2.);
    assert!(w.get_copied_shown(), "a click on inline code copies it");
    assert_eq!(take(), [] as [Value; 0]);
    w.set_copied_shown(false);
    let code = text_of("`cargo test`");
    let (p, sz) = (code.absolute_position(), code.size());
    mouse_click_at(w, p.x + sz.width / 2., p.y + sz.height / 2.);
    assert!(w.get_copied_shown(), "in a table's cell too");
    assert_eq!(take(), [] as [Value; 0]);
    w.set_copied_shown(false);
    ui.command(&state(json!({}))).unwrap();

    // The message box takes a real click and typing; Enter sends.
    mouse_click(w, "message");
    type_text(w, "hi");
    assert_eq!(w.get_draft(), "hi");
    type_text(w, "\n");
    assert_eq!(take(), [json!({ "t": "send", "link": "", "text": "hi" })]);
    assert_eq!(w.get_draft(), "");

    // Files: picked by the app, shown above the box until sent; a file alone can be sent; a sent file shows in its bubble.
    click(w, "Attach files");
    assert_eq!(take(), [json!({ "t": "attach" })]);
    // A picture shows as a thumbnail (decoded on a thread).
    let dir = std::env::temp_dir().join(format!("uq-ui-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let png = dir.join("shot.png");
    image::RgbaImage::from_pixel(40, 30, image::Rgba([200, 30, 30, 255])).save(&png).unwrap();
    let shot = json!({ "name": "shot.png", "path": png.to_str().unwrap(), "image": true });
    ui.command(&state(json!({ "attachments": [shot.clone(), { "name": "notes.pdf", "path": "/nope/notes.pdf", "image": false }] }))).unwrap();
    ui.settle_pictures();
    let atts = w.get_attachments();
    assert!(atts.row_data(0).unwrap().has_thumb && !atts.row_data(1).unwrap().has_thumb);
    click(w, "Remove notes.pdf");
    assert_eq!(take(), [json!({ "t": "unattach", "index": 1 })]);
    ui.command(&state(json!({ "attachments": [shot] }))).unwrap();
    click(w, "Send");
    assert_eq!(take(), [json!({ "t": "send", "link": "", "text": "" })]);
    ui.command(&state(json!({ "messages": [ { "key": "1", "kind": "me", "text": "hello" }, { "key": "2", "kind": "agent", "text": "**hi** there" }, { "key": "5", "kind": "me", "text": "", "files": ["shot.png"] } ] }))).unwrap();
    assert_eq!(ui.window.get_messages().row_data(2).unwrap().files, "shot.png");
    ui.command(&state(json!({}))).unwrap();

    // Picking another chat.
    click(w, "chat Ops");
    assert_eq!(take(), [json!({ "t": "select", "id": "k2" })]);

    // Rows already shown stay; new ones are appended; another chat replaces them.
    ui.command(&state(json!({ "messages": [ { "key": "1", "kind": "me", "text": "hello" }, { "key": "2", "kind": "agent", "text": "**hi** there, edited" }, { "key": "3", "kind": "agent", "text": "more" } ] }))).unwrap();
    assert_eq!(shown_keys(&ui), ["1", "2", "3"]);
    ui.command(&state(json!({ "current": "k2", "access": "disconnected", "messages": [ { "key": "9", "kind": "agent", "text": "ops" } ] }))).unwrap();
    assert_eq!(shown_keys(&ui), ["9"]);
    assert_eq!(w.get_chat().name, "Ops");

    // Sending: Enter / the button send the draft for the current chat.
    w.set_draft("ship it".into());
    click(w, "Send");
    assert_eq!(take(), [json!({ "t": "send", "link": "k2", "text": "ship it" })]);
    assert_eq!(w.get_draft(), "");
    // Nothing to send while the chat is blocked.
    ui.command(&state(json!({ "current": "k2", "blocked": "No link right now." }))).unwrap();
    assert!(!exists(w, "Send"));

    // The info column: access for this computer, per main agent.
    ui.command(&state(json!({ "current": "k2", "access": "disconnected", "workers": [ { "name": "build", "detail": "claude · ~/p", "state": "working" } ] }))).unwrap();
    click(w, "Info");
    // It slides in.
    i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(500));
    click(w, "Give access");
    assert_eq!(take(), [json!({ "t": "access", "link": "k2", "on": true })]);
    ui.command(&state(json!({ "current": "", "access": "connected", "workers": [ { "name": "build", "detail": "claude · ~/p", "state": "working" } ] }))).unwrap();
    click(w, "Revoke access");
    assert_eq!(take(), [json!({ "t": "access", "link": "", "on": false })]);
    // Its workers: each opens its session, read-only, instead of the chat.
    click(w, "Open worker build");
    assert_eq!(take(), [json!({ "t": "openWorker", "name": "build" })]);
    ui.command(&state(json!({ "workerView": { "name": "build", "state": "working", "detail": "claude · ~/p" }, "messages": [ { "key": "w1", "kind": "agent", "text": "building" } ] }))).unwrap();
    assert_eq!(shown_keys(&ui), ["w1"]);
    assert!(!exists(w, "message") && !exists(w, "Reply"));
    click(w, "Back to the chat");
    assert_eq!(take(), [json!({ "t": "closeWorker" })]);
    ui.command(&state(json!({}))).unwrap();
    click(w, "Close info");
    // It slides away.
    i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(500));
    assert!(!exists(w, "Revoke access"));

    // Replying: to a whole message (the agent's; not one's own), then the bar above the box; Escape or its button cancels.
    click(w, "Reply");
    assert_eq!(take(), [json!({ "t": "reply", "key": "2" })]);
    ui.command(&state(json!({ "replying": { "key": "2", "who": "小默", "text": "hi there" } }))).unwrap();
    click(w, "Cancel reply");
    assert_eq!(take(), [json!({ "t": "cancelReply" })]);
    // A quoted message shows what it answers.
    ui.command(&state(json!({ "messages": [ { "key": "1", "kind": "me", "text": "hello", "reply": { "who": "小默", "text": "hi there" } } ] }))).unwrap();
    assert_eq!(w.get_messages().row_data(0).unwrap().reply_who, "小默");
    // A click on the quote goes to the message it answers; that row is lit a moment.
    ui.command(&state(json!({ "messages": [ { "key": "2", "kind": "agent", "text": "hi there" }, { "key": "1", "kind": "me", "text": "hello", "reply": { "who": "小默", "text": "hi there", "key": "2" } } ] }))).unwrap();
    click(w, "Show the quoted message");
    assert_eq!(take(), [json!({ "t": "jump", "key": "2" })]);
    ui.command(&state(json!({ "jump": { "key": "2", "index": 0, "tick": 1 } }))).unwrap();
    assert_eq!((w.get_lit_key().as_str(), w.get_jump_index(), w.get_jump_tick()), ("2", 0, 1));
    // No reply to one's own message: its only Reply button is the agent's.
    assert_eq!(controls(w, "Reply").len(), 1);
    // In a long chat the list goes to it: here the last one, from the top (the test's list isn't followed to its end).
    let many: Vec<Value> = (0..40).map(|i| json!({ "key": format!("m{i}"), "kind": "agent", "text": format!("message number {i}\nwith\nsome\nlines") })).collect();
    ui.command(&state(json!({ "messages": many }))).unwrap();
    i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(2000));
    let on_screen = |label: &str| ElementHandle::find_by_accessible_label(w, label).any(|e| { let y = e.absolute_position().y; y >= 0. && y < 700. });
    assert!(on_screen("message number 0\nwith\nsome\nlines") && !on_screen("message number 39\nwith\nsome\nlines"));
    ui.command(&state(json!({ "messages": many, "jump": { "key": "m39", "index": 39, "tick": 2 } }))).unwrap();
    for _ in 0..40 { i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(16)); }
    assert!(on_screen("message number 39\nwith\nsome\nlines") && !on_screen("message number 0\nwith\nsome\nlines"));
    // And back up to one in the middle.
    ui.command(&state(json!({ "messages": many, "jump": { "key": "m20", "index": 20, "tick": 3 } }))).unwrap();
    for _ in 0..40 { i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(16)); }
    assert!(on_screen("message number 20\nwith\nsome\nlines") && !on_screen("message number 39\nwith\nsome\nlines"));

    // Formatting keys mark the selection: Ctrl+A then Ctrl+B.
    mouse_click(w, "message");
    type_text(w, "bold me");
    key_combo(w, slint::platform::Key::Control, "a");
    key_combo(w, slint::platform::Key::Control, "b");
    assert_eq!(w.get_draft(), "**bold me**");
    w.set_draft("".into());

    // Tool calls: one line, opened by a click.
    ui.command(&state(json!({ "messages": [ { "key": "t1", "kind": "tools", "text": "Used 2 tools", "calls": [ { "name": "Bash", "line": "ls", "state": "ok", "detail": "a b" }, { "name": "Read", "line": "x.md", "state": "run" } ] } ] }))).unwrap();
    assert!(w.get_messages().row_data(0).unwrap().running);
    click(w, "Used 2 tools");
    assert!(w.get_messages().row_data(0).unwrap().expanded);
    click(w, "Used 2 tools");
    assert!(!w.get_messages().row_data(0).unwrap().expanded);
    ui.command(&state(json!({}))).unwrap();

    // The chat list's column is dragged wider; the width goes to the app when let go.
    mouse_drag(w, (300.5, 400.), (360.5, 400.));
    assert_eq!(take(), [json!({ "t": "layout", "side": 360.0, "info": 300.0 })]);
    ui.command(&state(json!({ "sideWidth": 300 }))).unwrap();

    // Text size scales the words.
    ui.command(&state(json!({ "fontSize": 18 }))).unwrap();
    assert!((w.global::<uniqlaw_window::Theme>().get_k() - 18. / 14.).abs() < 1e-4);
    ui.command(&state(json!({}))).unwrap();

    // Approvals and choices.
    ui.command(&state(json!({ "asks": [ { "id": "a1", "kind": "approval", "title": "run git push", "options": ["Allow once", "Deny"] } ] }))).unwrap();
    click(w, "Deny");
    assert_eq!(take(), [json!({ "t": "answer", "kind": "approval", "id": "a1", "index": 1 })]);

    // Settings: language, font, text size.
    click(w, "Settings");
    click(w, "Large");
    assert_eq!(take(), [json!({ "t": "fontSize", "size": 16 })]);
    click(w, "Back");
    // In another language the window's own words change.
    assert_eq!(w.global::<uniqlaw_window::Words>().invoke_system_font(), "System font");
    ui.command(&state(json!({ "lang": "zh-TW" }))).unwrap();
    assert_eq!(w.global::<uniqlaw_window::Words>().invoke_system_font(), "系統字型");
    ui.command(&state(json!({ "lang": "en" }))).unwrap();
    assert_eq!(w.global::<uniqlaw_window::Words>().invoke_system_font(), "System font");

    // Settings: unpair asks first; Stop all asks first.
    click(w, "Settings");
    // In Settings too: a click beside the field ends the typing in it (a taller window: the field in view).
    w.window().set_size(slint::LogicalSize::new(1000., 1100.));
    mouse_click(w, "Address of the main agent");
    type_text(w, "x");
    mouse_click_at(w, 900., 28.);
    type_text(w, "y");
    assert_eq!(controls(w, "Address of the main agent")[0].accessible_value().unwrap(), "x");
    w.window().set_size(slint::LogicalSize::new(1000., 700.));
    // Appearance: the theme and the internal messages.
    click(w, "Light");
    assert_eq!(take(), [json!({ "t": "theme", "value": "light" })]);
    click(w, "Show internal messages");
    assert_eq!(take(), [json!({ "t": "showInternal", "on": true })]);
    assert!(w.global::<uniqlaw_window::Theme>().get_dark());
    ui.command(&state(json!({ "theme": "light", "themeSetting": "light", "showInternal": true }))).unwrap();
    assert!(!w.global::<uniqlaw_window::Theme>().get_dark());
    assert_eq!(controls(w, "Light")[0].accessible_checked(), Some(true));
    ui.command(&state(json!({}))).unwrap();
    assert!(w.global::<uniqlaw_window::Theme>().get_dark());
    // Permissions: this computer's own level. No row until its daemon has said it; picking one is an intent, and
    // the note says while the daemon doesn't run with it yet, or why it won't.
    assert!(!exists(w, "Strict"));
    ui.command(&state(json!({ "level": "moderate" }))).unwrap();
    assert_eq!(controls(w, "Moderate")[0].accessible_checked(), Some(true));
    assert!(ElementHandle::find_by_accessible_label(w, "level: moderate").next().is_some());
    assert!(ElementHandle::find_by_accessible_label(w, "level pending").next().is_none());
    click(w, "Strict");
    assert_eq!(take(), [json!({ "t": "level", "level": "strict" })]);
    ui.command(&state(json!({ "level": "strict", "levelPending": true }))).unwrap();
    assert_eq!(controls(w, "Strict")[0].accessible_checked(), Some(true));
    assert!(ElementHandle::find_by_accessible_label(w, "level pending").next().is_some());
    ui.command(&state(json!({ "level": "strict", "levelPending": true, "levelError": "could not reload" }))).unwrap();
    assert!(ElementHandle::find_by_accessible_label(w, "level error").next().is_some());
    assert!(ElementHandle::find_by_accessible_label(w, "level pending").next().is_none());
    ui.command(&state(json!({}))).unwrap();
    click(w, "Unpair Ops");
    assert!(take().is_empty());
    click(w, "Unpair");
    assert_eq!(take(), [json!({ "t": "unpair", "link": "k2" })]);
    // Settings' Stop all (drawn after the pairing form, where the testing backend's search does not reach) opens
    // the same dialog as the tray's: confirming it is the kill.
    w.set_kill_open(true);
    assert!(take().is_empty());
    click(w, "Stop all");
    assert_eq!(take(), [json!({ "t": "kill" })]);
    assert!(!w.get_kill_open());
    click(w, "Start UniQlaw when I log in");
    assert_eq!(take(), [json!({ "t": "atLogin", "on": true })]);

    // The tray's Stop all asks in the window.
    ui.command(r#"{"t":"askKill"}"#).unwrap();
    assert!(w.get_kill_open());
    click(w, "Cancel");
    assert!(!w.get_kill_open());

    // Pairing: the form, then the code.
    ui.command(&state(json!({ "view": "pair" }))).unwrap();
    // A click on the page around a field ends the typing in it.
    mouse_click(w, "Address of the main agent");
    type_text(w, "ab");
    mouse_click_at(w, 900., 650.);
    type_text(w, "cd");
    assert_eq!(controls(w, "Address of the main agent")[0].accessible_value().unwrap(), "ab");
    let addr = controls(w, "Address of the main agent");
    addr[0].set_accessible_value("  https://hub.example.com/i/x ");
    click(w, "Pair");
    assert_eq!(take(), [json!({ "t": "pair", "main": "https://hub.example.com/i/x", "name": "" })]);
    ui.command(&state(json!({ "view": "pair", "pairingCode": "123-456" }))).unwrap();
    assert!(ElementHandle::find_by_accessible_label(w, "pairing code").next().is_some());
    click(w, "Cancel");
    assert_eq!(take(), [json!({ "t": "cancelPair" })]);

    // First run, and the daemon not running.
    ui.command(&state(json!({ "view": "setup", "setupDir": "/home/u/.local/share/uniqlaw/node", "setupAgents": "Coding agents found: claude" }))).unwrap();
    // The level the computer starts with is picked here: moderate unless another is.
    assert_eq!(controls(w, "Moderate")[0].accessible_checked(), Some(true));
    click(w, "Set up and start");
    assert_eq!(take(), [json!({ "t": "setup", "roots": "~", "atLogin": true, "level": "moderate" })]);
    click(w, "Locked");
    assert!(take().is_empty());
    assert!(ElementHandle::find_by_accessible_label(w, "level: locked").next().is_some());
    click(w, "Set up and start");
    assert_eq!(take(), [json!({ "t": "setup", "roots": "~", "atLogin": true, "level": "locked" })]);
    ui.command(&state(json!({ "view": "unavailable", "unavailableMessage": "not running" }))).unwrap();
    click(w, "Start");
    assert_eq!(take(), [json!({ "t": "start" })]);

    // An agent's desktop: listed in the info column and one click from the chat; taken over, the pointer and the keys go there.
    let desk = |extra: Value| {
        let mut d = json!({ "id": "main|", "name": "The agent's desktop", "state": "running", "note": "Running" });
        if let (Value::Object(b), Value::Object(m)) = (&mut d, extra) { for (k, v) in m { b.insert(k, v); } }
        d
    };
    ui.command(&state(json!({ "desks": [desk(json!({}))] }))).unwrap();
    if !exists(w, "message") { click(w, "Settings"); }
    click(w, "The agent's desktop");
    assert_eq!(take(), [json!({ "t": "openDesk", "id": "main|" })]);
    ui.command(&state(json!({ "desks": [desk(json!({}))], "desk": desk(json!({ "state": "stopped" })) }))).unwrap();
    assert!(!exists(w, "message") && !exists(w, "Take over"));
    click(w, "Start the desktop");
    assert_eq!(take(), [json!({ "t": "desk", "action": "start" })]);
    let dir = std::env::temp_dir().join(format!("uq-ui-desk-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("s");
    let srv = std::os::unix::net::UnixListener::bind(&path).unwrap();
    let shown = |mine: bool| state(json!({ "desk": desk(json!({ "mine": mine, "socket": path.to_str().unwrap() })) }));
    ui.command(&shown(false)).unwrap();
    let (mut s, _) = srv.accept().unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    s.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
    s.write_all(b"RFB 003.008\n\x01\x01\0\0\0\0").unwrap();
    s.write_all(&[&[0, 200, 0, 100][..], &[0; 20]].concat()).unwrap();
    // (The version, the security type, "shared", the pixel format, six encodings, the first request.)
    let mut skip = [0; 12 + 1 + 1 + 20 + 28 + 10];
    s.read_exact(&mut skip).unwrap();
    // The picture comes through the event loop, which this backend has none of.
    w.set_desk_frame(slint::Image::from_rgba8(slint::SharedPixelBuffer::new(200, 100)));
    w.set_desk_live(true);
    assert!(exists(w, "The desktop's screen"));
    let at = |x: f32, y: f32| {
        let i = &controls(w, "The desktop's screen")[0];
        let (p, z) = (i.absolute_position(), i.size());
        assert!((z.width / z.height - 2.).abs() < 0.01, "drawn in its own shape");
        (p.x + z.width * x / 200., p.y + z.height * y / 100.)
    };
    // Only looking: nothing goes there.
    let (x, y) = at(50.5, 25.5);
    mouse_click_at(w, x, y);
    type_text(w, "a");
    click(w, "Take over");
    assert_eq!(take(), [json!({ "t": "desk", "action": "take" })]);
    ui.command(&shown(true)).unwrap();
    slint::platform::update_timers_and_animations();
    let (x, y) = at(50.5, 25.5);
    mouse_click_at(w, x, y);
    // (Slint tells where the pointer is once more after a button went up.)
    let mut got = [0; 24];
    s.read_exact(&mut got).unwrap();
    assert_eq!(got, [5, 0, 0, 50, 0, 25, 5, 1, 0, 50, 0, 25, 5, 0, 0, 50, 0, 25, 5, 0, 0, 50, 0, 25]);
    type_text(w, "a");
    let mut got = [0; 16];
    s.read_exact(&mut got).unwrap();
    assert_eq!(got, [4, 1, 0, 0, 0, 0, 0, 0x61, 4, 0, 0, 0, 0, 0, 0, 0x61]);
    // The text field: whole words, here one no keyboard has.
    controls(w, "Text for the desktop, with any input method")[0].set_accessible_value("好");
    click(w, "Type it there");
    s.read_exact(&mut got).unwrap();
    assert_eq!(got[..8], [4, 1, 0, 0, 1, 0, 0x59, 0x7d]);
    // Larger: the lists make room.
    click(w, "Larger");
    assert!(!exists(w, "Settings"));
    click(w, "Larger");
    assert!(exists(w, "Settings"));
    click(w, "Give it back");
    click(w, "Back to the chat");
    assert_eq!(take(), [json!({ "t": "desk", "action": "release" }), json!({ "t": "closeDesk" })]);
    ui.command(&state(json!({}))).unwrap();
    assert!(exists(w, "message"));
    assert_eq!(s.read(&mut got).unwrap(), 0);
    assert!(ui.command(r#"{"t":"nope"}"#).is_err());
}
