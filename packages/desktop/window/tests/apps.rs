// Apps in the window, without a screen (Slint's testing backend): the list and an app's rows in, what a person does
// to them out as intents about a row.
use i_slint_backend_testing::ElementHandle;
use serde_json::{json, Value};
use std::cell::RefCell;
use std::rc::Rc;
use uniqlaw_window::{wire, AppWindow, Ui};

fn state(extra: Value) -> String {
    let mut s = json!({
        "view": "app", "computer": "studio", "current": "", "linked": true, "access": "connected", "headerStatus": "Linked",
        "chats": [ { "id": "", "name": "Mo", "preview": "hi", "time": "21:40", "state": "connected" } ],
        "links": [ { "id": "", "name": "Mo", "address": "http://a" } ],
        "mode": "apps",
        "appGroups": [ { "link": "", "name": "Mo", "available": true, "note": "" } ],
        "apps": [ { "id": "desk", "link": "", "name": "Desk", "status": "All fine", "pinned": true }, { "id": "bills", "link": "", "name": "Bills", "status": "", "pinned": false } ],
        "appsHint": "Choose an app on the left.", "tooDeep": "Nested too deep to show here."
    });
    if let (Value::Object(base), Value::Object(more)) = (&mut s, extra) { for (k, v) in more { base.insert(k, v); } }
    json!({ "t": "state", "state": s }).to_string()
}

fn controls(w: &AppWindow, label: &str) -> Vec<ElementHandle> {
    ElementHandle::find_by_accessible_label(w, label).filter(|e| e.accessible_role() != Some(i_slint_backend_testing::AccessibleRole::Text)).collect()
}
fn click(w: &AppWindow, label: &str) {
    let found = controls(w, label);
    assert!(!found.is_empty(), "nothing labelled {label:?}");
    found[0].invoke_accessible_default_action();
}
fn exists(w: &AppWindow, label: &str) -> bool { !controls(w, label).is_empty() }
fn says(w: &AppWindow, text: &str) -> bool { ElementHandle::find_by_accessible_label(w, text).next().is_some() }
fn mouse_click(w: &AppWindow, label: &str) {
    use slint::platform::{PointerEventButton, WindowEvent};
    use slint::ComponentHandle;
    let found = controls(w, label);
    assert!(!found.is_empty(), "nothing labelled {label:?}");
    let (p, s) = (found[0].absolute_position(), found[0].size());
    let position = slint::LogicalPosition::new(p.x + s.width / 2., p.y + s.height / 2.);
    w.window().dispatch_event(WindowEvent::PointerMoved { position });
    w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
    w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
}
fn type_text(w: &AppWindow, text: &str) {
    use slint::platform::WindowEvent;
    use slint::ComponentHandle;
    for c in text.chars() {
        w.window().dispatch_event(WindowEvent::KeyPressed { text: c.to_string().into() });
        w.window().dispatch_event(WindowEvent::KeyReleased { text: c.to_string().into() });
    }
}

/// A column of `depth` nested columns with a text at the bottom.
fn nested(depth: usize) -> Value {
    let mut rows: Vec<Value> = (0..depth).map(|i| json!({ "key": format!("c{i}"), "kind": "column", "holds": true, "enabled": true, "row": 0, "col": 0, "children": [i + 1] })).collect();
    rows.push(json!({ "key": "leaf", "kind": "text", "enabled": true, "row": 0, "col": 0, "text": "At the bottom", "variant": "body" }));
    json!({ "t": "appRows", "rows": rows, "ack": 0 })
}

#[test]
fn apps_protocol() {
    i_slint_backend_testing::init_no_event_loop();
    let ui = Ui::new(AppWindow::new().unwrap());
    let got: Rc<RefCell<Vec<Value>>> = Rc::default();
    let sink = got.clone();
    wire(&ui, Rc::new(move |v| sink.borrow_mut().push(v)));
    // How wide the window draws an app is said whenever that changes (the app process lays the cards out for it):
    // kept apart from what a person does.
    let widths: Rc<RefCell<Vec<f64>>> = Rc::default();
    let seen = widths.clone();
    let take = move || std::mem::take(&mut *got.borrow_mut()).into_iter().filter(|v| {
        if v["t"] != "appWidth" { return true; }
        seen.borrow_mut().push(v["width"].as_f64().unwrap_or(0.));
        false
    }).collect::<Vec<_>>();
    let w = &ui.window;
    use slint::ComponentHandle;
    w.window().set_size(slint::LogicalSize::new(1000., 700.));
    w.show().unwrap();

    // Chats | Apps at the top of the left column; in Apps the agent's apps are listed, and nothing is shown yet.
    ui.command(&state(json!({ "mode": "chats" }))).unwrap();
    assert!(exists(w, "message"));
    assert!(!exists(w, "Desk"));
    click(w, "Apps");
    assert_eq!(take(), [json!({ "t": "mode", "value": "apps" })]);
    ui.command(&state(json!({}))).unwrap();
    assert!(!exists(w, "message"));
    // No app chosen: every app is there twice, in the list and as a tile of the wall; the hint is for when there
    // is none.
    assert!(!says(w, "Choose an app on the left."));
    assert_eq!(controls(w, "Desk").len(), 2);
    assert_eq!(controls(w, "Bills").len(), 2);
    assert!(take().is_empty());
    assert_eq!(widths.borrow().len(), 1);
    assert!(widths.borrow()[0] > 280. && widths.borrow()[0] <= 1180.);
    ui.command(&state(json!({ "apps": [] }))).unwrap();
    assert!(says(w, "Choose an app on the left."));
    ui.command(&state(json!({}))).unwrap();
    // One agent: its apps need no title.
    assert!(!says(w, "Mo"));
    click(w, "Desk");
    assert_eq!(take(), [json!({ "t": "selectApp", "id": "desk", "link": "" })]);

    // Several main agents: a title for each one's apps (in the list and on the wall), also for one without apps.
    // An app is chosen with its agent's link; one whose agent's link is down is there, and can't be chosen.
    let down = "Not connected to Bo: its apps show when the link is back.";
    let several = |bo: bool| json!({
        "appGroups": [ { "link": "", "name": "Mo", "available": true, "note": "" }, { "link": "k2", "name": "Bo", "available": bo, "note": if bo { "" } else { down } },
            { "link": "k3", "name": "Cy", "available": true, "note": "No apps yet. Ask Cy in the chat to make one." } ],
        "apps": [ { "id": "desk", "link": "", "name": "Desk", "status": "All fine", "pinned": true }, { "id": "desk", "link": "k2", "name": "Desk of Bo", "status": "", "pinned": false } ],
    });
    ui.command(&state(several(false))).unwrap();
    for title in ["Mo", "Bo", "Cy", down, "No apps yet. Ask Cy in the chat to make one."] {
        assert_eq!(ElementHandle::find_by_accessible_label(w, title).count(), 2, "{title}");
    }
    assert_eq!(controls(w, "Desk of Bo").len(), 2);
    for c in controls(w, "Desk of Bo") { assert_eq!(c.accessible_enabled(), Some(false)); c.invoke_accessible_default_action(); }
    mouse_click(w, "Desk of Bo");
    assert!(take().is_empty());
    click(w, "Desk");
    assert_eq!(take(), [json!({ "t": "selectApp", "id": "desk", "link": "" })]);
    ui.command(&state(several(true))).unwrap();
    assert!(!says(w, down));
    for c in controls(w, "Desk of Bo") { assert_eq!(c.accessible_enabled(), Some(true)); }
    mouse_click(w, "Desk of Bo");
    assert_eq!(take(), [json!({ "t": "selectApp", "id": "desk", "link": "k2" })]);
    // The one of the two apps of that id that is shown is the one marked in the list.
    ui.command(&state({ let mut v = several(true); v["app"] = json!({ "id": "desk", "link": "k2", "name": "Desk of Bo", "agent": "Bo" }); v })).unwrap();
    assert!(says(w, "Bo"));
    click(w, "All apps");
    assert_eq!(take(), [json!({ "t": "selectApp", "id": "" })]);
    // The agents alone, none with an app: the wall still says so for each.
    ui.command(&state({ let mut v = several(true); v["apps"] = json!([]); v["appsHint"] = json!(""); v })).unwrap();
    assert_eq!(ElementHandle::find_by_accessible_label(w, "Cy").count(), 2);
    ui.command(&state(json!({}))).unwrap();

    // The app: its title bar, and its rows as they come (a row holds others by their indexes).
    let head = json!({ "id": "desk", "name": "Desk", "status": "All fine", "pinned": true, "agent": "Mo" });
    ui.command(&state(json!({ "app": head.clone() }))).unwrap();
    let rows = |name: &str, ack: u64| json!({ "t": "appRows", "ack": ack, "rows": [
        { "key": "root", "kind": "column", "holds": true, "enabled": true, "row": 0, "col": 0, "gap": 10, "children": [1, 2, 3, 5, 6, 7] },
        { "key": "title", "kind": "text", "enabled": true, "row": 0, "col": 0, "text": "Living room", "variant": "h2" },
        { "key": "sw", "kind": "switch", "enabled": true, "row": 1, "col": 0, "label": "Lamp", "on": false },
        { "key": "go", "kind": "button", "holds": true, "enabled": true, "row": 2, "col": 0, "label": "Go", "step": 250, "children": [4] },
        { "key": "go_t", "kind": "text", "enabled": true, "row": 0, "col": 0, "text": "Go", "variant": "body", "plain": true, "align": "center" },
        { "key": "name", "kind": "field", "enabled": true, "row": 3, "col": 0, "label": "Name", "text": name, "variant": "shortText" },
        { "key": "tabs#tabs", "kind": "tabbar", "enabled": true, "row": 4, "col": 0, "items": [ { "text": "Now", "on": true }, { "text": "Later", "on": false } ] },
        { "key": "tile", "kind": "tile", "enabled": true, "row": 5, "col": 0, "label": "Air", "text": "24 °C", "flag": true }
    ] }).to_string();
    ui.command(&rows("Ada", 0)).unwrap();
    assert_eq!(ui.apps.rows().len(), 8);
    assert!(says(w, "Living room"));

    // What a person does comes out as an intent about the row, counted.
    click(w, "Lamp");
    assert_eq!(take(), [json!({ "t": "appPick", "key": "sw", "what": "switch", "index": 0, "value": "", "n": 1 })]);
    click(w, "Go");
    assert_eq!(take(), [json!({ "t": "appPress", "key": "go", "n": 2 })]);
    click(w, "Later");
    assert_eq!(take(), [json!({ "t": "appPick", "key": "tabs#tabs", "what": "tab", "index": 1, "value": "", "n": 3 })]);
    click(w, "Air, 24 °C");
    assert_eq!(take(), [json!({ "t": "appPress", "key": "tile", "n": 4 })]);

    // Typing: every change is reported, and the row keeps what was typed when older rows arrive (made before the
    // controller saw it); rows made after it are taken.
    mouse_click(w, "Name");
    type_text(w, "!");
    let typed = take();
    assert_eq!(typed.last().unwrap(), &json!({ "t": "appInput", "key": "name", "part": "value", "value": "Ada!", "n": 5 }));
    let text_of = |ui: &Ui| ui.apps.rows().iter().find(|r| r.key == "name").unwrap().text.clone();
    ui.command(&rows("Ada", 4)).unwrap();
    assert_eq!(text_of(&ui), "Ada!");
    ui.command(&rows("ADA!", 5)).unwrap();
    assert_eq!(text_of(&ui), "ADA!");
    take();

    // The title bar: refresh, and the menu's pin, delete (asked first) and "tell the agent".
    click(w, "Refresh app");
    assert_eq!(take(), [json!({ "t": "appAct", "action": "refresh" })]);
    click(w, "App menu");
    click(w, "Unpin");
    assert_eq!(take(), [json!({ "t": "appAct", "action": "pin" })]);
    click(w, "App menu");
    click(w, "Tell Mo what to change");
    mouse_click(w, "Tell the agent");
    type_text(w, "bigger");
    click(w, "Send to the agent");
    // The Name box lost the focus to this one: that is when a text box's value is taken.
    assert_eq!(take(), [json!({ "t": "appCommit", "key": "name", "n": 6 }), json!({ "t": "appTell", "text": "bigger" })]);
    click(w, "App menu");
    click(w, "Delete");
    assert!(take().is_empty());
    click(w, "Delete app");
    assert_eq!(take(), [json!({ "t": "appAct", "action": "delete" })]);

    // A note above the app (where an agent's reply shows), an error, toasts.
    let mut noted = head.clone();
    noted["note"] = json!("Sent to Mo.");
    noted["error"] = json!("the hub did not answer");
    ui.command(&state(json!({ "app": noted, "appToasts": [ { "text": "Noted", "tone": "info" } ] }))).unwrap();
    assert!(says(w, "Sent to Mo.") && says(w, "the hub did not answer") && says(w, "Noted"));

    // A dial reports where the pointer is in its own square (180 wide), and once more when it lets go; a button
    // that repeats says so again and again while it is held, and stops when it is let go.
    ui.command(&json!({ "t": "appRows", "ack": 6, "rows": [
        { "key": "root", "kind": "column", "holds": true, "enabled": true, "row": 0, "col": 0, "gap": 10, "children": [1, 2, 4] },
        { "key": "dial", "kind": "dial", "enabled": true, "row": 0, "col": 0, "label": "Target", "text": "21.5 °C", "value": 21.5, "min": 16, "max": 30, "step": 0.5, "w": 180, "h": 15,
          "path": "M 32 148 A 81 81 0 1 1 148 148", "path2": "M 32 148 A 81 81 0 0 1 60 30", "items": [ { "x": 60, "y": 30 } ] },
        { "key": "up", "kind": "button", "holds": true, "enabled": true, "row": 1, "col": 0, "label": "Louder", "flag": true, "step": 250, "children": [3] },
        { "key": "up_t", "kind": "text", "enabled": true, "row": 0, "col": 0, "text": "Louder", "variant": "body", "plain": true, "align": "center" },
        { "key": "bri", "kind": "slider", "enabled": true, "row": 2, "col": 0, "label": "Brightness", "text": "60", "value": 60, "min": 0, "max": 100, "step": 1 }
    ] }).to_string()).unwrap();
    take();
    {
        use slint::platform::{PointerEventButton, WindowEvent};
        // A slider is a bar: a press a quarter of the way along it says 25 (on its steps), and letting go says done.
        let bar = &controls(w, "Brightness")[0];
        let (p, size) = (bar.absolute_position(), bar.size());
        assert!((size.height - 30.).abs() < 1., "the bar is {} high", size.height);
        let position = slint::LogicalPosition::new(p.x + size.width * 0.25, p.y + 15.);
        w.window().dispatch_event(WindowEvent::PointerMoved { position });
        w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
        w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
        let got = take();
        assert_eq!(got.len(), 2, "{got:?}");
        assert_eq!((got[0]["t"].as_str(), got[0]["key"].as_str(), got[0]["value"].as_f64()), (Some("appInput"), Some("bri"), Some(25.)));
        assert_eq!((got[1]["t"].as_str(), got[1]["key"].as_str()), (Some("appCommit"), Some("bri")));
        // The window keeps where it was left until the app's rows say otherwise.
        assert_eq!(ui.apps.rows().iter().find(|r| r.key == "bri").unwrap().value, 25.);

        let dial = &controls(w, "Target")[0];
        let (p, size) = (dial.absolute_position(), dial.size());
        assert!((size.width - 180.).abs() < 1. && (size.height - 180.).abs() < 1., "the dial is {}x{}", size.width, size.height);
        let position = slint::LogicalPosition::new(p.x + 90., p.y + 6.);
        w.window().dispatch_event(WindowEvent::PointerMoved { position });
        w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
        w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
        let got = take();
        let points: Vec<&Value> = got.iter().filter(|v| v["t"] == "appPoint").collect();
        assert_eq!(points.len(), 2, "{got:?}");
        assert_eq!((points[0]["key"].as_str(), points[0]["phase"].as_str(), points[1]["phase"].as_str()), (Some("dial"), Some("move"), Some("up")));
        assert!((points[0]["x"].as_f64().unwrap() - 90.).abs() < 1.5 && (points[0]["y"].as_f64().unwrap() - 6.).abs() < 1.5, "{:?}", points[0]);

        let b = &controls(w, "Louder")[0];
        let (p, size) = (b.absolute_position(), b.size());
        let position = slint::LogicalPosition::new(p.x + size.width / 2., p.y + size.height / 2.);
        w.window().dispatch_event(WindowEvent::PointerMoved { position });
        w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
        let presses = |v: Vec<Value>| v.iter().filter(|x| x["t"] == "appPress" && x["key"] == "up").count();
        assert_eq!(presses(take()), 1);
        for _ in 0..3 { i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(260)); }
        assert_eq!(presses(take()), 3);
        w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
        i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(600));
        assert_eq!(presses(take()), 0);
    }

    // Sixteen levels are drawn; what is deeper says so instead of vanishing.
    ui.command(&nested(15).to_string()).unwrap();
    assert!(says(w, "At the bottom"));
    ui.command(&nested(16).to_string()).unwrap();
    assert!(!says(w, "At the bottom") && says(w, "Nested too deep to show here."));

    // A Canvas: the scene comes as an SVG document and is one picture; a pointer on it is reported in the scene's
    // own coordinates, with how large it is drawn. 200 by 100 units, no wider than 400: 2 pixels a unit.
    let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><path d="M0 0L200 0L200 100L0 100Z" fill="#224466"/><text x="10" y="20" font-size="12" fill="#ffffff">Hi</text></svg>"##;
    let canvas = |flag: bool, svg: &str| json!({ "t": "appRows", "ack": 0, "rows": [
        { "key": "root", "kind": "column", "holds": true, "enabled": true, "row": 0, "col": 0, "children": [1] },
        { "key": "board", "kind": "canvas", "enabled": true, "row": 0, "col": 0, "text": svg, "plain": true, "label": "Board", "w": 200, "h": 100, "min": 0, "step": 0, "max": 400, "value": 720, "flag": flag } ] }).to_string();
    ui.command(&canvas(true, svg)).unwrap();
    take();
    let board = ElementHandle::find_by_accessible_label(w, "Board").next().expect("the canvas");
    let (p, size) = (board.absolute_position(), board.size());
    assert!((size.width - 400.).abs() < 1. && (size.height - 200.).abs() < 1., "drawn {}x{}", size.width, size.height);
    {
        use slint::platform::{PointerEventButton, WindowEvent};
        let at = |x: f32, y: f32| slint::LogicalPosition::new(p.x + x, p.y + y);
        w.window().dispatch_event(WindowEvent::PointerMoved { position: at(100., 50.) });
        w.window().dispatch_event(WindowEvent::PointerPressed { position: at(100., 50.), button: PointerEventButton::Left });
        w.window().dispatch_event(WindowEvent::PointerMoved { position: at(300., 150.) });
        w.window().dispatch_event(WindowEvent::PointerReleased { position: at(300., 150.), button: PointerEventButton::Left });
    }
    let got = take();
    let near = |v: &Value, x: f64, y: f64| (v["x"].as_f64().unwrap() - x).abs() < 0.6 && (v["y"].as_f64().unwrap() - y).abs() < 0.6 && (v["scale"].as_f64().unwrap() - 2.).abs() < 0.02;
    assert_eq!(got.iter().map(|v| (v["t"].as_str().unwrap(), v["key"].as_str().unwrap(), v["phase"].as_str().unwrap())).collect::<Vec<_>>(),
        [("appCanvas", "board", "down"), ("appCanvas", "board", "move"), ("appCanvas", "board", "up")], "{got:?}");
    assert!(near(&got[0], 50., 25.) && near(&got[1], 150., 75.) && near(&got[2], 150., 75.), "{got:?}");
    assert!(got[0]["n"].as_u64().unwrap() < got[2]["n"].as_u64().unwrap());
    // The document is not kept as a text of the row, and one that is not SVG draws nothing rather than failing.
    ui.command(&canvas(true, "not svg")).unwrap();
    assert!(exists(w, "Board"));
    // A canvas the app only shows takes no pointer.
    ui.command(&canvas(false, svg)).unwrap();
    {
        use slint::platform::{PointerEventButton, WindowEvent};
        let position = slint::LogicalPosition::new(p.x + 100., p.y + 50.);
        w.window().dispatch_event(WindowEvent::PointerPressed { position, button: PointerEventButton::Left });
        w.window().dispatch_event(WindowEvent::PointerReleased { position, button: PointerEventButton::Left });
    }
    assert!(take().is_empty());

    // No rows: nothing of the app is left.
    ui.command(&json!({ "t": "appRows", "rows": [], "ack": 9 }).to_string()).unwrap();
    assert!(ui.apps.rows().is_empty() && !says(w, "Nested too deep to show here."));
    assert!(ui.command(r#"{"t":"appRows","rows":7}"#).is_err());
}
