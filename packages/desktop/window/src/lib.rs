//! The window of the UniQlaw desktop app. It draws what the app process sends and reports what the person does; it
//! holds no state of its own beyond what is on screen (drafts, which panel is open). The protocol, one JSON object
//! per line:
//! - in (stdin): `{"t":"state","state":{…}}` (everything to draw, see [`State`]), `{"t":"raise"}`, `{"t":"askKill"}`,
//!   `{"t":"open","panel":"settings"|"info"|""}`
//! - out (stdout): intents, see [`wire`].
slint::include_modules!();

use serde::Deserialize;
use serde_json::{json, Value};
use slint::{ComponentHandle, Image, Model, ModelRc, SharedString, StyledText, VecModel};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatJ { pub id: String, pub name: String, pub avatar: String, pub preview: String, pub time: String, pub unread: i32, pub state: String }

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MsgJ { pub key: String, pub kind: String, pub who: String, pub text: String, pub time: String, pub live: bool, pub tone: String, pub files: Vec<String> }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AskJ { pub id: String, pub kind: String, pub title: String, pub body: String, pub options: Vec<String> }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerJ { pub name: String, pub detail: String, pub state: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct LinkJ { pub id: String, pub name: String, pub address: String, pub computer: String, pub state: String }

/// Everything the window shows (src/view.ts builds it).
#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub view: String,
    pub computer: String,
    pub error: String,
    pub busy: bool,
    pub chats: Vec<ChatJ>,
    pub current: String,
    pub linked: bool,
    pub access: String,
    pub header_status: String,
    pub messages: Vec<MsgJ>,
    pub asks: Vec<AskJ>,
    pub workers: Vec<WorkerJ>,
    pub working: bool,
    pub blocked: String,
    pub links: Vec<LinkJ>,
    pub at_login: bool,
    pub at_login_error: String,
    pub pairing_code: String,
    pub pairing_error: String,
    pub pair_reset: i32,
    pub setup_dir: String,
    pub setup_agents: String,
    pub unavailable_message: String,
    /// "light" | "dark" (resolved), and the setting ("system" | "light" | "dark").
    pub theme: String,
    pub theme_setting: String,
    pub show_internal: bool,
    pub attachments: Vec<String>,
}

/// What the window keeps between states: the conversation's rows (updated in place, so the list keeps its scroll
/// position), which chat they belong to, and loaded avatars.
pub struct Ui {
    pub window: AppWindow,
    messages: Rc<VecModel<Msg>>,
    shown: RefCell<(String, Vec<MsgJ>)>,
    avatars: RefCell<HashMap<String, Image>>,
}

/// Markdown for Slint's StyledText, which has no code blocks, headings, quotes, rules, images or HTML: those become
/// what it does have (code lines as inline code, headings bold, quotes behind a bar, images as links). Whatever it
/// still refuses is shown as plain text.
pub fn slint_markdown(s: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut fence: Option<String> = None;
    for line in s.lines() {
        let t = line.trim_start();
        if let Some(f) = &fence {
            if t.starts_with(f.as_str()) { fence = None; continue; }
            if line.trim().is_empty() { out.push("\u{a0}  ".into()); continue; }
            // Inline code keeps the indent (no-break spaces) and its own backticks (a longer delimiter).
            let indent = line.len() - t.len();
            let body = format!("{}{}", "\u{a0}".repeat(indent), t.trim_end());
            let ticks = if body.contains('`') { "``" } else { "`" };
            let pad = if body.starts_with('`') || body.ends_with('`') { " " } else { "" };
            out.push(format!("{ticks}{pad}{body}{pad}{ticks}  "));
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") { fence = Some(t[..3].to_string()); continue; }
        let mut l = if let Some(h) = t.strip_prefix('#') {
            let h = h.trim_start_matches('#');
            if h.starts_with(' ') || h.is_empty() { format!("**{}**", h.trim()) } else { line.to_string() }
        } else if let Some(q) = t.strip_prefix('>') {
            format!("│ {}", q.trim_start())
        } else if !t.is_empty() && t.chars().all(|c| c == '-' || c == '*' || c == '_' || c == ' ') && t.chars().filter(|c| !c.is_whitespace()).count() >= 3 {
            "———".to_string()
        } else if line.starts_with("    ") && !t.starts_with(['-', '*', '+']) && !t.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            // Indented code: its line as text.
            t.to_string()
        } else {
            line.to_string()
        };
        l = l.replace("![", "[");
        // A tag-looking `<x` is text.
        let mut esc = String::with_capacity(l.len());
        let mut chars = l.chars().peekable();
        while let Some(c) = chars.next() {
            if c == '<' && chars.peek().is_some_and(|n| n.is_ascii_alphabetic() || *n == '/' || *n == '!') { esc.push_str("\\<"); } else { esc.push(c); }
        }
        out.push(esc);
    }
    out.join("\n")
}

fn md(s: &str) -> StyledText {
    StyledText::from_markdown(&slint_markdown(s)).or_else(|_| StyledText::from_markdown(s)).unwrap_or_else(|_| StyledText::from_plain_text(s))
}

#[cfg(test)]
mod tests {
    use super::slint_markdown;
    #[test]
    fn markdown_slint_can_draw() {
        for s in ["a\n```js\nlet x = `y`;\n  z()\n```\nb", "# Head\ntext", "> quoted", "---", "![pic](x.png)", "<b>x</b> and a < b", "    indented", "**ok** `code`\n- a\n- b"] {
            let m = slint_markdown(s);
            assert!(slint::StyledText::from_markdown(&m).is_ok(), "{s:?} -> {m:?}");
        }
        assert_eq!(slint_markdown("# Title"), "**Title**");
        assert_eq!(slint_markdown("```\nx\n```"), "`x`  ");
    }
}
fn model<T: Clone + 'static>(v: Vec<T>) -> ModelRc<T> { ModelRc::new(VecModel::from(v)) }
fn initial(name: &str) -> SharedString { name.chars().find(|c| !c.is_whitespace()).map(|c| c.to_uppercase().collect::<String>()).unwrap_or_default().into() }

fn msg(m: &MsgJ) -> Msg {
    Msg { key: m.key.as_str().into(), kind: m.kind.as_str().into(), who: m.who.as_str().into(), text: md(&m.text), plain: m.text.as_str().into(),
        time: m.time.as_str().into(), live: m.live, tone: m.tone.as_str().into(), files: m.files.join(" · ").into(),
        has_text: !m.text.trim().is_empty() }
}

impl Ui {
    pub fn new(window: AppWindow) -> Rc<Self> {
        let messages = Rc::new(VecModel::<Msg>::default());
        window.set_messages(ModelRc::from(messages.clone()));
        Rc::new(Ui { window, messages, shown: RefCell::new((String::from("\u{0}"), vec![])), avatars: RefCell::new(HashMap::new()) })
    }

    fn avatar(&self, path: &str) -> Option<Image> {
        if path.is_empty() { return None; }
        let mut cache = self.avatars.borrow_mut();
        if let Some(i) = cache.get(path) { return Some(i.clone()); }
        let img = Image::load_from_path(std::path::Path::new(path)).ok()?;
        cache.insert(path.to_string(), img.clone());
        Some(img)
    }

    fn chat_item(&self, c: &ChatJ) -> ChatItem {
        let av = self.avatar(&c.avatar);
        ChatItem { id: c.id.as_str().into(), name: c.name.as_str().into(), initial: initial(&c.name), has_avatar: av.is_some(), avatar: av.unwrap_or_default(),
            preview: c.preview.as_str().into(), time: c.time.as_str().into(), unread: c.unread, state: c.state.as_str().into() }
    }

    /// Draws a state.
    pub fn apply(&self, s: &State) {
        let w = &self.window;
        w.set_view(if s.view.is_empty() { "app".into() } else { s.view.as_str().into() });
        w.set_computer(s.computer.as_str().into());
        w.set_error(s.error.as_str().into());
        w.set_busy(s.busy);
        let chats: Vec<ChatItem> = s.chats.iter().map(|c| self.chat_item(c)).collect();
        let chat = chats.iter().find(|c| c.id.as_str() == s.current).cloned().unwrap_or_default();
        w.set_chats(model(chats));
        w.set_chat(chat);
        w.set_current(s.current.as_str().into());
        w.set_linked(s.linked);
        w.set_access(s.access.as_str().into());
        w.set_header_status(s.header_status.as_str().into());
        w.set_asks(model(s.asks.iter().map(|a| Ask { id: a.id.as_str().into(), kind: a.kind.as_str().into(), title: a.title.as_str().into(), body: md(&a.body), has_body: !a.body.trim().is_empty(),
            options: model(a.options.iter().map(|o| SharedString::from(o.as_str())).collect()) }).collect()));
        w.set_workers(model(s.workers.iter().map(|x| WorkerRow { name: x.name.as_str().into(), detail: x.detail.as_str().into(), state: x.state.as_str().into() }).collect()));
        w.set_working(s.working);
        w.set_blocked(s.blocked.as_str().into());
        w.set_links(model(s.links.iter().map(|l| LinkRow { id: l.id.as_str().into(), name: l.name.as_str().into(), address: l.address.as_str().into(),
            computer: l.computer.as_str().into(), state: l.state.as_str().into() }).collect()));
        w.set_at_login(s.at_login);
        w.set_at_login_error(s.at_login_error.as_str().into());
        w.set_pairing_code(s.pairing_code.as_str().into());
        w.set_pairing_error(s.pairing_error.as_str().into());
        w.set_pair_reset(s.pair_reset);
        w.set_setup_dir(s.setup_dir.as_str().into());
        w.set_setup_agents(s.setup_agents.as_str().into());
        w.set_unavailable_message(s.unavailable_message.as_str().into());
        w.global::<Theme>().set_dark(s.theme != "light");
        w.set_theme_setting(if s.theme_setting.is_empty() { "system".into() } else { s.theme_setting.as_str().into() });
        w.set_show_internal(s.show_internal);
        w.set_attachments(model(s.attachments.iter().map(|a| SharedString::from(a.as_str())).collect()));
        self.apply_messages(&s.current, &s.messages);
    }

    /// The conversation: rows already shown are updated in place and new ones appended, so the list keeps its place;
    /// another chat (or a history that no longer starts the same) replaces them. The newest stay in view when they
    /// were, and after a message of the person's own.
    fn apply_messages(&self, chat: &str, rows: &[MsgJ]) {
        let mut shown = self.shown.borrow_mut();
        let same_chat = shown.0 == chat;
        let keys_match = same_chat && shown.1.len() <= rows.len() && shown.1.iter().zip(rows).all(|(a, b)| a.key == b.key);
        let at_bottom = self.window.get_at_bottom();
        let mut scroll = !same_chat;
        if keys_match {
            for (i, (old, new)) in shown.1.iter().zip(rows).enumerate() {
                if old != new { self.messages.set_row_data(i, msg(new)); }
            }
            let added = &rows[shown.1.len()..];
            for r in added { self.messages.push(msg(r)); }
            if !added.is_empty() && (at_bottom || added.iter().any(|r| r.kind == "me")) { scroll = true; }
            if added.is_empty() && at_bottom && shown.1.last() != rows.last() { scroll = true; }
        } else {
            self.messages.set_vec(rows.iter().map(msg).collect::<Vec<_>>());
            scroll = true;
        }
        *shown = (chat.to_string(), rows.to_vec());
        if scroll {
            // After the list has laid out the new rows.
            let weak = self.window.as_weak();
            slint::Timer::single_shot(std::time::Duration::from_millis(30), move || {
                if let Some(w) = weak.upgrade() { w.set_scroll_tick(w.get_scroll_tick() + 1); w.set_at_bottom(true); }
            });
        }
    }

    /// A line from the app process.
    pub fn command(&self, line: &str) -> Result<(), String> {
        let v: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        match v.get("t").and_then(Value::as_str) {
            Some("state") => { let s: State = serde_json::from_value(v.get("state").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())?; self.apply(&s); }
            Some("raise") => { let _ = self.window.show(); self.window.window().set_minimized(false); }
            // Opens a panel: "settings" | "info" | "" (the chat alone).
            Some("open") => {
                let p = v.get("panel").and_then(Value::as_str).unwrap_or("");
                self.window.set_settings_open(p == "settings");
                if p == "info" { self.window.set_info_open(true); }
            }
            Some("askKill") => { let _ = self.window.show(); self.window.window().set_minimized(false); self.window.set_kill_open(true); }
            other => return Err(format!("unknown command {other:?}")),
        }
        Ok(())
    }
}

/// Reports what the person does to `out`, one JSON value per intent.
pub fn wire(ui: &Rc<Ui>, out: Rc<dyn Fn(Value)>) {
    let w = &ui.window;
    let o = out.clone();
    w.on_select_chat(move |id| o(json!({ "t": "select", "id": id.as_str() })));
    let o = out.clone();
    w.on_send(move |link, text| o(json!({ "t": "send", "link": link.as_str(), "text": text.as_str() })));
    let o = out.clone();
    w.on_answer(move |a, i| o(json!({ "t": "answer", "kind": a.kind.as_str(), "id": a.id.as_str(), "index": i })));
    let o = out.clone();
    w.on_set_access(move |link, on| o(json!({ "t": "access", "link": link.as_str(), "on": on })));
    let o = out.clone();
    w.on_pair(move |main, name| o(json!({ "t": "pair", "main": main.trim(), "name": name.trim() })));
    let o = out.clone();
    w.on_cancel_pair(move || o(json!({ "t": "cancelPair" })));
    let o = out.clone();
    w.on_unpair(move |link| o(json!({ "t": "unpair", "link": link.as_str() })));
    let o = out.clone();
    w.on_set_at_login(move |on| o(json!({ "t": "atLogin", "on": on })));
    let o = out.clone();
    w.on_stop_all(move || o(json!({ "t": "kill" })));
    let o = out.clone();
    w.on_submit_setup(move |roots, at_login| o(json!({ "t": "setup", "roots": roots.as_str(), "atLogin": at_login })));
    let o = out.clone();
    w.on_start_daemon(move || o(json!({ "t": "start" })));
    let o = out.clone();
    w.on_set_theme(move |t| o(json!({ "t": "theme", "value": t.as_str() })));
    let o = out.clone();
    w.on_set_show_internal(move |on| o(json!({ "t": "showInternal", "on": on })));
    let o = out.clone();
    w.on_attach(move || o(json!({ "t": "attach" })));
    let o = out.clone();
    w.on_unattach(move |i| o(json!({ "t": "unattach", "index": i })));
    let o = out;
    w.on_dismiss_error(move || o(json!({ "t": "dismissError" })));
    let weak = w.as_weak();
    w.on_copy_text(move |t| { if let Some(w) = weak.upgrade() { w.invoke_copy_now(t); } });
}

/// Rows currently in the conversation (tests).
pub fn shown_keys(ui: &Ui) -> Vec<String> { ui.messages.iter().map(|m| m.key.to_string()).collect() }
