//! An app's rows (docs/design/apps.md §4.3, §5.3): the app process sends the app as a flat list
//! (`{"t":"appRows","rows":[…],"ack":n}`, src/app-view.ts), this side keeps it in one model that the generated
//! levels read (build.rs, ui/apps.slint), and reports what the person does with a row.
//!
//! Every intent about a row carries a count `n`; the rows carry `ack`, the last count the app process had seen when
//! it made them. What the person typed or moved after that is kept over the rows' own value, so a state that was on
//! its way while they typed does not put the box back.
use crate::{md, AppTree, AppWindow, Item, Node};
use serde::Deserialize;
use serde_json::{json, Value};
use slint::{Color, ComponentHandle, Image, Model, ModelRc, VecModel};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ItemJ {
    pub kind: String, pub text: String, pub sub: String, pub value: String, pub tone: String, pub path: String, pub on: bool,
    pub x: f32, pub y: f32, pub w: f32, pub h: f32,
    /// "#rrggbb".
    pub color: String,
    /// A picture's file.
    pub image: String,
}

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RowJ {
    pub key: String, pub kind: String, pub holds: bool, pub variant: String, pub tone: String, pub align: String, pub valign: String,
    pub text: String, pub label: String, pub unit: String, pub hint: String, pub note: String, pub path: String, pub path2: String,
    pub value: f32, pub min: f32, pub max: f32, pub step: f32, pub w: f32, pub h: f32,
    pub on: bool, pub enabled: bool, pub flag: bool,
    /// The text is drawn as it is (not as Markdown).
    pub plain: bool,
    pub color: String, pub image: String,
    pub weight: f32, pub row: i32, pub col: i32, pub gap: f32,
    /// As wide as this and no wider (0: as wide as it is).
    pub cell: f32,
    pub items: Vec<ItemJ>, pub children: Vec<i32>,
}

pub fn color(s: &str) -> Option<Color> {
    let h = s.strip_prefix('#')?;
    if h.len() != 6 { return None; }
    let v = u32::from_str_radix(h, 16).ok()?;
    Some(Color::from_rgb_u8((v >> 16) as u8, (v >> 8) as u8, v as u8))
}

/// The most pictures kept loaded (a camera's snapshot is a new file every time).
const PICTURES: usize = 256;

pub struct AppRows {
    model: Rc<VecModel<Node>>,
    last: RefCell<Vec<RowJ>>,
    /// Rows the person changed here, with the count of the intent that said so.
    edited: RefCell<HashMap<String, u64>>,
    count: Cell<u64>,
    pictures: RefCell<HashMap<String, Option<Image>>>,
}

impl AppRows {
    pub fn new(window: &AppWindow) -> Rc<Self> {
        let model = Rc::new(VecModel::<Node>::default());
        window.global::<AppTree>().set_nodes(ModelRc::from(model.clone()));
        Rc::new(AppRows { model, last: RefCell::new(vec![]), edited: RefCell::new(HashMap::new()), count: Cell::new(0), pictures: RefCell::new(HashMap::new()) })
    }

    fn picture(&self, path: &str) -> Option<Image> {
        if path.is_empty() { return None; }
        let mut cache = self.pictures.borrow_mut();
        if let Some(i) = cache.get(path) { return i.clone(); }
        if cache.len() >= PICTURES { cache.clear(); }
        let img = Image::load_from_path(std::path::Path::new(path)).ok();
        cache.insert(path.to_string(), img.clone());
        img
    }

    fn node(&self, r: &RowJ) -> Node {
        // A Canvas's scene is an SVG document in its text: drawn as a picture, at whatever size it is shown.
        let canvas = r.kind == "canvas";
        let image = if canvas { Image::load_from_svg_data(r.text.as_bytes()).ok() } else { self.picture(&r.image) };
        Node {
            key: r.key.as_str().into(), kind: r.kind.as_str().into(), holds: r.holds, variant: r.variant.as_str().into(), tone: r.tone.as_str().into(),
            align: r.align.as_str().into(), valign: r.valign.as_str().into(), text: if canvas { Default::default() } else { r.text.as_str().into() }, label: r.label.as_str().into(),
            unit: r.unit.as_str().into(), hint: r.hint.as_str().into(), note: r.note.as_str().into(), path: r.path.as_str().into(), path2: r.path2.as_str().into(),
            value: r.value, min: r.min, max: r.max, step: r.step, w: r.w, h: r.h, on: r.on, enabled: r.enabled, flag: r.flag, plain: r.plain,
            color: color(&r.color).unwrap_or_default(), has_color: color(&r.color).is_some(),
            has_image: image.is_some(), image: image.unwrap_or_default(),
            md: if r.plain || canvas { Default::default() } else { md(&r.text) },
            weight: r.weight, row: r.row, col: r.col, gap: r.gap, cell: r.cell,
            items: ModelRc::new(VecModel::from(r.items.iter().map(|i| Item {
                kind: i.kind.as_str().into(), text: i.text.as_str().into(), sub: i.sub.as_str().into(), value: i.value.as_str().into(), tone: i.tone.as_str().into(),
                path: i.path.as_str().into(), on: i.on, x: i.x, y: i.y, w: i.w, h: i.h, color: color(&i.color).unwrap_or_default(),
                image: self.picture(&i.image).unwrap_or_default(),
            }).collect::<Vec<_>>())),
            children: ModelRc::new(VecModel::from(r.children.clone())),
        }
    }

    /// The app's rows as the app process sees them. Rows whose place and kind are as before are changed in place
    /// (a text box keeps its cursor, the page its scroll position); otherwise the list is made anew.
    pub fn apply(&self, mut rows: Vec<RowJ>, ack: u64) {
        let mut last = self.last.borrow_mut();
        {
            let mut edited = self.edited.borrow_mut();
            edited.retain(|_, c| *c > ack);
            if !edited.is_empty() {
                let old: HashMap<&str, &RowJ> = last.iter().map(|r| (r.key.as_str(), r)).collect();
                for r in rows.iter_mut() {
                    if !edited.contains_key(&r.key) { continue; }
                    if let Some(o) = old.get(r.key.as_str()) { r.text = o.text.clone(); r.unit = o.unit.clone(); r.hint = o.hint.clone(); r.value = o.value; r.on = o.on; }
                }
            }
        }
        let same = last.len() == rows.len() && last.iter().zip(&rows).all(|(a, b)| a.key == b.key && a.kind == b.kind && a.holds == b.holds && a.children == b.children);
        if same {
            for (i, r) in rows.iter().enumerate() { if last[i] != *r { self.model.set_row_data(i, self.node(r)); } }
        } else {
            self.model.set_vec(rows.iter().map(|r| self.node(r)).collect::<Vec<_>>());
        }
        *last = rows;
    }

    /// The rows now shown (tests).
    pub fn rows(&self) -> Vec<RowJ> { self.last.borrow().clone() }

    fn next(&self) -> u64 { self.count.set(self.count.get() + 1); self.count.get() }

    /// What the person did to a row is in the row before it is reported.
    fn keep(&self, key: &str, n: u64, f: impl FnOnce(&mut RowJ)) {
        self.edited.borrow_mut().insert(key.to_string(), n);
        let mut last = self.last.borrow_mut();
        let Some(i) = last.iter().position(|r| r.key == key) else { return };
        f(&mut last[i]);
        let node = self.node(&last[i]);
        drop(last);
        self.model.set_row_data(i, node);
    }
}

/// The intents about an app's rows: `appInput` (a text box, a slider, a check box), `appCommit` (it is done),
/// `appPress` (a button), `appPick` (a tab, an option, a day…), `appPoint` (a place on a dial or a hue ring),
/// `appCanvas` (a pointer on a Canvas).
pub fn wire(window: &AppWindow, rows: &Rc<AppRows>, out: Rc<dyn Fn(Value)>) {
    let tree = window.global::<AppTree>();
    let (o, r) = (out.clone(), rows.clone());
    tree.on_input_text(move |key, part, value| {
        let n = r.next();
        let (p, v) = (part.to_string(), value.to_string());
        r.keep(&key, n, |row| match p.as_str() { "end" => row.unit = v, "filter" => row.hint = v, _ => row.text = v });
        o(json!({ "t": "appInput", "key": key.as_str(), "part": part.as_str(), "value": value.as_str(), "n": n }));
    });
    let (o, r) = (out.clone(), rows.clone());
    tree.on_input_num(move |key, value| {
        let n = r.next();
        r.keep(&key, n, |row| row.value = value);
        o(json!({ "t": "appInput", "key": key.as_str(), "part": "value", "value": value, "n": n }));
    });
    let (o, r) = (out.clone(), rows.clone());
    tree.on_input_bool(move |key, value| {
        let n = r.next();
        r.keep(&key, n, |row| row.on = value);
        o(json!({ "t": "appInput", "key": key.as_str(), "part": "value", "value": value, "n": n }));
    });
    let (o, r) = (out.clone(), rows.clone());
    tree.on_commit(move |key| o(json!({ "t": "appCommit", "key": key.as_str(), "n": r.next() })));
    let (o, r) = (out.clone(), rows.clone());
    tree.on_press(move |key| o(json!({ "t": "appPress", "key": key.as_str(), "n": r.next() })));
    let (o, r) = (out.clone(), rows.clone());
    tree.on_pick(move |key, what, index, value| o(json!({ "t": "appPick", "key": key.as_str(), "what": what.as_str(), "index": index, "value": value.as_str(), "n": r.next() })));
    let (o, r) = (out.clone(), rows.clone());
    tree.on_canvas_point(move |key, x, y, scale, phase| o(json!({ "t": "appCanvas", "key": key.as_str(), "x": x, "y": y, "scale": scale, "phase": phase.as_str(), "n": r.next() })));
    let (o, r) = (out, rows.clone());
    tree.on_point(move |key, x, y, phase| o(json!({ "t": "appPoint", "key": key.as_str(), "x": x, "y": y, "phase": phase.as_str(), "n": r.next() })));
}
