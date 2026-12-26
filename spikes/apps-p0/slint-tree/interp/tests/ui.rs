// The same checks as the flat way's, on the interpreted window.
use i_slint_backend_testing::{AccessibleRole, ElementHandle};
use slint::ComponentHandle;
use std::cell::RefCell;
use std::rc::Rc;
use tree_interp::{build, recursion, set, In, Ui};

fn ui(root: &str) -> (Ui, Rc<RefCell<Vec<String>>>) {
    i_slint_backend_testing::init_no_event_loop();
    let lines = Rc::new(RefCell::new(Vec::new()));
    let l = lines.clone();
    let ui = build(&serde_json::from_str::<In>(root).unwrap(), move |line| l.borrow_mut().push(line)).unwrap();
    ui.app.show().unwrap();
    (ui, lines)
}

fn one(ui: &Ui, label: &str, role: AccessibleRole) -> ElementHandle {
    ElementHandle::find_by_accessible_label(&ui.app, label).find(|e| e.accessible_role() == Some(role)).unwrap_or_else(|| panic!("no {label:?}"))
}

fn has_text(ui: &Ui, t: &str) -> bool { ElementHandle::find_by_accessible_label(&ui.app, t).next().is_some() }

fn click(ui: &Ui, e: &ElementHandle) {
    use slint::platform::{PointerEventButton, WindowEvent};
    let (p, s) = (e.absolute_position(), e.size());
    let position = slint::LogicalPosition::new(p.x + s.width / 2., p.y + s.height / 2.);
    for ev in [WindowEvent::PointerMoved { position }, WindowEvent::PointerPressed { position, button: PointerEventButton::Left }, WindowEvent::PointerReleased { position, button: PointerEventButton::Left }] {
        ui.app.window().dispatch_event(ev);
    }
}

#[test]
fn inputs_reach_the_app_process_and_values_set_from_outside_show() {
    let (ui, lines) = ui(include_str!("../../screen.json"));
    for t in ["客廳", "吊燈", "現在 26.5°C", "濕度 58%", "耗電", "1.2 kW"] { assert!(has_text(&ui, t), "{t} is not drawn"); }
    click(&ui, &one(&ui, "開關", AccessibleRole::Switch));
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"light-on","t":"input","value":false}"#);
    one(&ui, "亮度", AccessibleRole::Slider).invoke_accessible_increment_action();
    let last: serde_json::Value = serde_json::from_str(lines.borrow().last().unwrap()).unwrap();
    assert_eq!(last["id"], "light-level");
    assert!(last["value"].as_f64().unwrap() > 60.);
    click(&ui, &one(&ui, "場景名稱", AccessibleRole::TextInput));
    for c in "晚安".chars() {
        ui.app.window().dispatch_event(slint::platform::WindowEvent::KeyPressed { text: c.to_string().into() });
        ui.app.window().dispatch_event(slint::platform::WindowEvent::KeyReleased { text: c.to_string().into() });
    }
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"scene-name","t":"input","value":"晚安"}"#);
    one(&ui, "目標溫度", AccessibleRole::Slider).invoke_accessible_increment_action();
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"ac-dial","t":"input","value":25.0}"#);
    one(&ui, "電影模式", AccessibleRole::Button).invoke_accessible_default_action();
    assert_eq!(lines.borrow().last().unwrap(), r#"{"id":"movie","t":"action"}"#);

    set(&ui, r#"{"t":"set","id":"light-level","value":15}"#);
    assert_eq!(one(&ui, "亮度", AccessibleRole::Slider).accessible_value().unwrap().parse::<f32>().unwrap(), 15.);
    set(&ui, r#"{"t":"set","id":"light-on","value":true}"#);
    assert_eq!(one(&ui, "開關", AccessibleRole::Switch).accessible_checked(), Some(true));
    set(&ui, r#"{"t":"set","id":"scene-name","value":"電影"}"#);
    assert_eq!(one(&ui, "場景名稱", AccessibleRole::TextInput).accessible_value().unwrap(), "電影");
    set(&ui, r#"{"t":"set","id":"ac-dial","value":18}"#);
    assert_eq!(one(&ui, "目標溫度", AccessibleRole::Slider).accessible_value().unwrap().parse::<f32>().unwrap(), 18.);
}

#[test]
fn nesting_far_past_the_flat_way_s_limit() {
    // Not without end: the compiler and the interpreter go down the tree on the stack. 60 levels overflow a test
    // thread's 2 MB in a debug build; `tree-interp --nest N` finds where a release build stops.
    let mut s = String::from(r#"{"id":"leaf","kind":"text","text":"bottom"}"#);
    for d in (0..30).rev() { s = format!(r#"{{"id":"c{d}","kind":"column","children":[{s}]}}"#); }
    let (ui, _) = ui(&s);
    assert!(has_text(&ui, "bottom"));
}

#[test]
fn a_component_cannot_hold_itself() {
    let said = recursion().unwrap_err();
    println!("{said}");
    assert!(said.to_lowercase().contains("recurs") || said.contains("Unknown element"), "{said}");
}
