// The window's half of the protocol, without a screen (Slint's testing backend): a state in, clicks on what it
// shows, the intents out.
use i_slint_backend_testing::ElementHandle;
use serde_json::{json, Value};
use std::cell::RefCell;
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
    ui.command(&state(json!({ "attachments": ["shot.png", "notes.pdf"] }))).unwrap();
    click(w, "Remove notes.pdf");
    assert_eq!(take(), [json!({ "t": "unattach", "index": 1 })]);
    ui.command(&state(json!({ "attachments": ["shot.png"] }))).unwrap();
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
    click(w, "Give access");
    assert_eq!(take(), [json!({ "t": "access", "link": "k2", "on": true })]);
    ui.command(&state(json!({ "current": "", "access": "connected" }))).unwrap();
    click(w, "Revoke access");
    assert_eq!(take(), [json!({ "t": "access", "link": "", "on": false })]);
    click(w, "Close info");
    assert!(!exists(w, "Revoke access"));

    // Approvals and choices.
    ui.command(&state(json!({ "asks": [ { "id": "a1", "kind": "approval", "title": "run git push", "options": ["Allow once", "Deny"] } ] }))).unwrap();
    click(w, "Deny");
    assert_eq!(take(), [json!({ "t": "answer", "kind": "approval", "id": "a1", "index": 1 })]);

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
    click(w, "Set up and start");
    assert_eq!(take(), [json!({ "t": "setup", "roots": "~", "atLogin": true })]);
    ui.command(&state(json!({ "view": "unavailable", "unavailableMessage": "not running" }))).unwrap();
    click(w, "Start");
    assert_eq!(take(), [json!({ "t": "start" })]);

    assert!(ui.command(r#"{"t":"nope"}"#).is_err());
}
