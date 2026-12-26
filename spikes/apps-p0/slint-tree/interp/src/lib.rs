//! Way 2. The tree becomes the text of a .slint component (nested as deep as the tree is), compiled when it
//! arrives. Each node's value is a property of the window, so a later value needs no new compile.
use serde::Deserialize;
use slint::ComponentHandle;
use slint_interpreter::{ComponentInstance, Value};

pub const PRELUDE: &str = include_str!("prelude.slint");

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct In {
    pub id: String, pub kind: String, pub text: String, pub unit: String, pub path: String,
    pub value: f32, pub min: f32, pub max: f32, pub on: bool, pub weight: f32,
    pub options: Vec<String>, pub children: Vec<In>,
}

fn quote(s: &str) -> String {
    let mut o = String::from("\"");
    for c in s.chars() {
        match c { '"' => o += "\\\"", '\\' => o += "\\\\", '\n' => o += "\\n", c if c.is_control() => {}, c => o.push(c) }
    }
    o + "\""
}

/// The window property that holds node number `at`'s value.
fn prop(at: usize) -> String { format!("v{at}") }

pub struct Written { pub source: String, /** id -> (property, kind) */ pub props: Vec<(String, String, String)> }

pub fn write(root: &In) -> Written {
    fn node(n: &In, pad: usize, decl: &mut String, props: &mut Vec<(String, String, String)>, out: &mut String) {
        let at = props.len();
        let p = prop(at);
        let id = quote(&n.id);
        let sp = " ".repeat(pad);
        let stretch = if n.weight > 0. { format!(" horizontal-stretch: {};", n.weight) } else { String::new() };
        let mut bind = |ty: &str, init: String| { decl.push_str(&format!("    in-out property <{ty}> {p}: {init};\n")); props.push((n.id.clone(), p.clone(), n.kind.clone())); };
        match n.kind.as_str() {
            "column" | "row" | "card" => {
                props.push((n.id.clone(), String::new(), n.kind.clone()));
                let el = match n.kind.as_str() { "column" => "XColumn", "row" => "XRow", _ => "XCard" };
                out.push_str(&format!("{sp}{el} {{{stretch}\n"));
                for c in &n.children { node(c, pad + 4, decl, props, out); }
                out.push_str(&format!("{sp}}}\n"));
            }
            "text" => { bind("string", quote(&n.text)); out.push_str(&format!("{sp}XText {{ text: root.{p}; size: {};{stretch} }}\n", n.value)); }
            "button" => { props.push((n.id.clone(), String::new(), n.kind.clone())); out.push_str(&format!("{sp}Button {{ text: {}; primary: {}; clicked => {{ root.action({id}); }}{stretch} }}\n", quote(&n.text), n.on)); }
            "switch" => { bind("bool", n.on.to_string()); out.push_str(&format!("{sp}Switch {{ text: {}; accessible-label: {}; checked <=> root.{p}; toggled => {{ root.input-bool({id}, self.checked); }} }}\n", quote(&n.text), quote(&n.text))); }
            "slider" => { bind("float", n.value.to_string()); out.push_str(&format!("{sp}XSlider {{ label: {}; min: {}; max: {}; value <=> root.{p}; moved(v) => {{ root.input-num({id}, v); }} }}\n", quote(&n.text), n.min, n.max)); }
            "textfield" => { bind("string", quote(&n.text)); out.push_str(&format!("{sp}LineEdit {{ placeholder-text: {}; accessible-label: {}; text <=> root.{p}; edited(t) => {{ root.input-text({id}, t); }} }}\n", quote(&n.unit), quote(&n.unit))); }
            "number" => { bind("int", (n.value as i32).to_string()); out.push_str(&format!("{sp}SpinBox {{ minimum: {}; maximum: {}; accessible-label: {}; value <=> root.{p}; edited(v) => {{ root.input-num({id}, v); }} }}\n", n.min as i32, n.max as i32, quote(&n.text))); }
            "dial" => { bind("float", n.value.to_string()); out.push_str(&format!("{sp}XDial {{ label: {}; unit: {}; min: {}; max: {}; value <=> root.{p}; moved(v) => {{ root.input-num({id}, v); }} }}\n", quote(&n.text), quote(&n.unit), n.min, n.max)); }
            "segmented" => { bind("float", n.value.to_string()); out.push_str(&format!("{sp}XSegmented {{ options: [{}]; value <=> root.{p}; picked(v) => {{ root.input-num({id}, v); }} }}\n", n.options.iter().map(|o| quote(o)).collect::<Vec<_>>().join(", "))); }
            "stat" => { bind("string", quote(&n.unit)); out.push_str(&format!("{sp}XStat {{ label: {}; shown: root.{p}; }}\n", quote(&n.text))); }
            "chart" => { bind("string", quote(&n.path)); out.push_str(&format!("{sp}XChart {{ label: {}; commands: root.{p}; }}\n", quote(&n.text))); }
            // Not in the catalog: a note in its place, the rest is drawn.
            other => { props.push((n.id.clone(), String::new(), n.kind.clone())); out.push_str(&format!("{sp}XText {{ text: {}; }}\n", quote(&format!("({other}: cannot be shown here)")))); }
        }
    }
    let (mut decl, mut props, mut body) = (String::new(), Vec::new(), String::new());
    node(root, 8, &mut decl, &mut props, &mut body);
    let source = format!(
        "{PRELUDE}\nexport component App inherits Window {{\n    callback input-num(string, float);\n    callback input-bool(string, bool);\n    callback input-text(string, string);\n    callback action(string);\n{decl}    title: \"tree-interp\";\n    background: #12151c;\n    preferred-width: 760px;\n    preferred-height: 560px;\n    init => {{ Palette.color-scheme = ColorScheme.dark; }}\n    VerticalLayout {{\n        padding: 16px; alignment: start;\n{body}    }}\n}}\n"
    );
    Written { source, props }
}

pub struct Ui { pub app: ComponentInstance, pub props: Vec<(String, String, String)>, pub compile_ms: f64 }

pub fn compile(source: &str) -> Result<slint_interpreter::ComponentDefinition, String> {
    let mut compiler = slint_interpreter::Compiler::default();
    compiler.set_style("fluent".into());
    let result = spin_on::spin_on(compiler.build_from_source(source.into(), "app.slint".into()));
    if result.has_errors() { return Err(result.diagnostics().map(|d| d.to_string()).collect::<Vec<_>>().join("\n")); }
    result.component("App").ok_or_else(|| "no App".to_string())
}

/// The tree drawn; `out` gets each line for the app process.
pub fn build(root: &In, out: impl Fn(String) + Clone + 'static) -> Result<Ui, String> {
    let w = write(root);
    let started = std::time::Instant::now();
    let def = compile(&w.source)?;
    let app = def.create().map_err(|e| e.to_string())?;
    let compile_ms = started.elapsed().as_secs_f64() * 1000.;
    let text = |v: &Value| match v { Value::String(s) => s.to_string(), _ => String::new() };
    let o = out.clone();
    app.set_callback("input-num", move |a| { if let Value::Number(n) = a[1] { o(serde_json::json!({ "t": "input", "id": text(&a[0]), "value": n }).to_string()); } Value::Void }).unwrap();
    let o = out.clone();
    app.set_callback("input-bool", move |a| { if let Value::Bool(b) = a[1] { o(serde_json::json!({ "t": "input", "id": text(&a[0]), "value": b }).to_string()); } Value::Void }).unwrap();
    let o = out.clone();
    app.set_callback("input-text", move |a| { o(serde_json::json!({ "t": "input", "id": text(&a[0]), "value": text(&a[1]) }).to_string()); Value::Void }).unwrap();
    app.set_callback("action", move |a| { out(serde_json::json!({ "t": "action", "id": text(&a[0]) }).to_string()); Value::Void }).unwrap();
    Ok(Ui { app, props: w.props, compile_ms })
}

/// {"t":"set","id":…,"value":…}: a property of the window, nothing is compiled.
pub fn set(ui: &Ui, line: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return };
    let Some(id) = v["id"].as_str() else { return };
    let Some((_, p, _)) = ui.props.iter().find(|(i, p, _)| i == id && !p.is_empty()) else { return };
    let value = match &v["value"] {
        serde_json::Value::Bool(b) => Value::Bool(*b),
        serde_json::Value::Number(x) => Value::Number(x.as_f64().unwrap_or(0.)),
        serde_json::Value::String(s) => Value::String(s.as_str().into()),
        _ => return,
    };
    let _ = ui.app.set_property(p, value);
}

/// Whether a component may hold itself (it may not: this returns the compiler's words).
pub fn recursion() -> Result<(), String> {
    compile("component Rec inherits VerticalLayout { in property <int> d; Text { text: d; } if d > 0: Rec { d: root.d - 1; } }\nexport component App inherits Window { Rec { d: 3; } }\n").map(|_| ())
}

pub fn show(ui: &Ui) { ui.app.show().unwrap(); }
