//! Way 1. The app process (TypeScript, in the product) sends a tree; this side lays it out as rows of one list
//! and reports what the person does. Lines of JSON both ways, as in uniqlaw-window.
slint::include_modules!();
use serde::Deserialize;
use slint::{Model, ModelRc, SharedString, VecModel};
use std::rc::Rc;

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct In {
    pub id: String, pub kind: String, pub text: String, pub unit: String, pub path: String,
    pub value: f32, pub min: f32, pub max: f32, pub on: bool, pub weight: f32,
    pub options: Vec<String>, pub children: Vec<In>,
}

/// Parents before children; a container names its children by row.
pub fn flatten(root: &In) -> Vec<Node> {
    fn add(n: &In, out: &mut Vec<Node>) -> i32 {
        let at = out.len();
        out.push(Node {
            id: n.id.as_str().into(), kind: n.kind.as_str().into(), text: n.text.as_str().into(), unit: n.unit.as_str().into(),
            path: n.path.as_str().into(), value: n.value, min: n.min, max: n.max, on: n.on, weight: n.weight,
            options: ModelRc::new(VecModel::from(n.options.iter().map(|o| SharedString::from(o.as_str())).collect::<Vec<_>>())),
            children: ModelRc::default(),
        });
        let kids: Vec<i32> = n.children.iter().map(|c| add(c, out)).collect();
        out[at].children = ModelRc::new(VecModel::from(kids));
        at as i32
    }
    let mut out = Vec::new();
    add(root, &mut out);
    out
}

pub struct Ui { pub app: App, pub nodes: Rc<VecModel<Node>> }

/// `out` gets each line for the app process.
pub fn build(out: impl Fn(String) + Clone + 'static) -> Ui {
    let app = App::new().unwrap();
    let nodes = Rc::new(VecModel::<Node>::default());
    let tree = app.global::<Tree>();
    tree.set_nodes(ModelRc::from(nodes.clone()));
    // What the person did goes into the row first: the list stays what is on screen, so a later value from
    // outside is a change (and shows) even when it is what the row held before the person touched the widget.
    fn keep(nodes: &VecModel<Node>, id: &str, f: impl FnOnce(&mut Node)) {
        if let Some(at) = nodes.iter().position(|n| n.id == id) { let mut n = nodes.row_data(at).unwrap(); f(&mut n); nodes.set_row_data(at, n); }
    }
    let (o, rows) = (out.clone(), nodes.clone());
    tree.on_input_num(move |id, v| { keep(&rows, &id, |n| n.value = v); o(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v }).to_string()) });
    let (o, rows) = (out.clone(), nodes.clone());
    tree.on_input_bool(move |id, v| { keep(&rows, &id, |n| n.on = v); o(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v }).to_string()) });
    let (o, rows) = (out.clone(), nodes.clone());
    tree.on_input_text(move |id, v| { keep(&rows, &id, |n| n.text = v.clone()); o(serde_json::json!({ "t": "input", "id": id.as_str(), "value": v.as_str() }).to_string()) });
    tree.on_action(move |id| out(serde_json::json!({ "t": "action", "id": id.as_str() }).to_string()));
    Ui { app, nodes }
}

/// One line from the app process: {"t":"tree","root":{…}} or {"t":"set","id":…,"value":…}.
pub fn wire(ui: &Ui, line: &str) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { return };
    match v["t"].as_str() {
        Some("tree") => {
            if let Ok(root) = serde_json::from_value::<In>(v["root"].clone()) { ui.nodes.set_vec(flatten(&root)); }
        }
        Some("set") => {
            let Some(id) = v["id"].as_str() else { return };
            let Some(at) = ui.nodes.iter().position(|n| n.id == id) else { return };
            let mut n = ui.nodes.row_data(at).unwrap();
            match &v["value"] {
                serde_json::Value::Bool(b) => n.on = *b,
                serde_json::Value::Number(x) => n.value = x.as_f64().unwrap_or(0.) as f32,
                serde_json::Value::String(s) => n.text = s.as_str().into(),
                _ => return,
            }
            ui.nodes.set_row_data(at, n);
        }
        _ => {}
    }
}
