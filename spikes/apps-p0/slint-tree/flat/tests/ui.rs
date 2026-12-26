// Without a screen (Slint's testing backend): the IoT screen in, the person's input out, a value set from outside.
use i_slint_backend_testing::{AccessibleRole, ElementHandle};
use std::cell::RefCell;
use std::rc::Rc;
use tree_flat::{build, wire, Ui};

fn screen() -> String { format!("{{\"t\":\"tree\",\"root\":{}}}", include_str!("../../screen.json")) }

fn ui() -> (Ui, Rc<RefCell<Vec<String>>>) {
    i_slint_backend_testing::init_no_event_loop();
    let lines = Rc::new(RefCell::new(Vec::new()));
    let l = lines.clone();
    let ui = build(move |line| l.borrow_mut().push(line));
    (ui, lines)
}

fn one(ui: &Ui, label: &str, role: AccessibleRole) -> ElementHandle {
    ElementHandle::find_by_accessible_label(&ui.app, label).find(|e| e.accessible_role() == Some(role)).unwrap_or_else(|| panic!("no {label:?}"))
}

fn has_text(ui: &Ui, t: &str) -> bool { ElementHandle::find_by_accessible_label(&ui.app, t).next().is_some() }

fn click(ui: &Ui, e: &ElementHandle) {
    use slint::platform::{PointerEventButton, WindowEvent};
    use slint::ComponentHandle;
    let (p, s) = (e.absolute_position(), e.size());
    let position = slint::LogicalPosition::new(p.x + s.width / 2., p.y + s.height / 2.);
    for ev in [WindowEvent::PointerMoved { position }, WindowEvent::PointerPressed { position, button: PointerEventButton::Left }, WindowEvent::PointerReleased { position, button: PointerEventButton::Left }] {
        ui.app.window().dispatch_event(ev);
    }
}

#[test]
fn inputs_reach_the_app_process_and_values_set_from_outside_show() {
    let (ui, lines) = ui();
    wire(&ui, &screen());
    slint::ComponentHandle::show(&ui.app).unwrap();
    for t in ["客廳", "吊燈", "現在 26.5°C", "濕度 58%", "耗電", "1.2 kW"] { assert!(has_text(&ui, t), "{t} is not drawn"); }

    // Switch: a real click.
    let sw = one(&ui, "開關", AccessibleRole::Switch);
    click(&ui, &sw);
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"light-on","t":"input","value":false}"#);
    // Slider: its accessible action (what a screen reader or the arrow keys do).
    let slider = one(&ui, "亮度", AccessibleRole::Slider);
    slider.invoke_accessible_increment_action();
    let last: serde_json::Value = serde_json::from_str(lines.borrow().last().unwrap()).unwrap();
    assert_eq!(last["id"], "light-level");
    assert!(last["value"].as_f64().unwrap() > 60.);
    // Text field: typed keys.
    let field = one(&ui, "場景名稱", AccessibleRole::TextInput);
    click(&ui, &field);
    for c in "晚安".chars() {
        slint::ComponentHandle::window(&ui.app).dispatch_event(slint::platform::WindowEvent::KeyPressed { text: c.to_string().into() });
        slint::ComponentHandle::window(&ui.app).dispatch_event(slint::platform::WindowEvent::KeyReleased { text: c.to_string().into() });
    }
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"scene-name","t":"input","value":"晚安"}"#);
    // Dial (drawn with Path): the accessible action, then a click on the arc's top.
    let dial = one(&ui, "目標溫度", AccessibleRole::Slider);
    dial.invoke_accessible_increment_action();
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"ac-dial","t":"input","value":25.0}"#);
    click(&ui, &dial);
    // Button: an action.
    let b = one(&ui, "電影模式", AccessibleRole::Button);
    b.invoke_accessible_default_action();
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"movie","t":"action"}"#);

    // The other way: after the person moved the slider (which ends the widget's binding), a value from outside.
    // `changed` handlers run when the event loop next turns: here, when the test's clock moves.
    let turn = || i_slint_backend_testing::mock_elapsed_time(std::time::Duration::from_millis(20));
    wire(&ui, r#"{"t":"set","id":"light-level","value":15}"#);
    turn();
    assert_eq!(one(&ui, "亮度", AccessibleRole::Slider).accessible_value().unwrap().parse::<f32>().unwrap(), 15.);
    wire(&ui, r#"{"t":"set","id":"light-on","value":true}"#);
    turn();
    assert_eq!(one(&ui, "開關", AccessibleRole::Switch).accessible_checked(), Some(true));
    wire(&ui, r#"{"t":"set","id":"scene-name","value":"電影"}"#);
    turn();
    assert_eq!(one(&ui, "場景名稱", AccessibleRole::TextInput).accessible_value().unwrap(), "電影");
    wire(&ui, r#"{"t":"set","id":"ac-dial","value":18}"#);
    turn();
    assert_eq!(one(&ui, "目標溫度", AccessibleRole::Slider).accessible_value().unwrap().parse::<f32>().unwrap(), 18.);
}

/// Columns nested `depth` deep around one text.
fn nested(depth: usize) -> String {
    let mut s = String::from(r#"{"id":"leaf","kind":"text","text":"bottom"}"#);
    for d in (0..depth).rev() { s = format!(r#"{{"id":"c{d}","kind":"column","children":[{s}]}}"#); }
    format!("{{\"t\":\"tree\",\"root\":{s}}}")
}

#[test]
fn nesting_shows_to_the_compiled_depth_and_a_note_past_it() {
    let (ui, _) = ui();
    let cap: usize = option_env!("A2UI_DEPTH").and_then(|v| v.parse().ok()).unwrap_or(12);
    slint::ComponentHandle::show(&ui.app).unwrap();
    wire(&ui, &nested(cap));
    assert!(has_text(&ui, "bottom"), "a leaf at level {cap} is drawn");
    wire(&ui, &nested(cap + 1));
    assert!(!has_text(&ui, "bottom"));
    assert!(has_text(&ui, "(nested too deep to show)"));
}
