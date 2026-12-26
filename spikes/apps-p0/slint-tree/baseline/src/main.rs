slint::include_modules!();
use std::io::Write;

fn main() {
    let app = App::new().unwrap();
    let out = |v: serde_json::Value| { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{v}"); };
    app.on_input_num(move |id, v| out(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v })));
    app.on_input_bool(move |id, v| out(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v })));
    app.on_input_text(move |id, v| out(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v.as_str() })));
    app.on_action(move |id| out(serde_json::json!({ "t": "action", "id": id.as_str() })));
    app.set_chart("M 0 30 L 100 10".into());
    app.run().unwrap();
}
