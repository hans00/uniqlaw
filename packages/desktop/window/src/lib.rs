//! The window of the UniQlaw desktop app. It draws what the app process sends and reports what the person does; it
//! holds no state of its own beyond what is on screen (drafts, which panel is open, which tool runs are opened). The
//! protocol, one JSON object per line:
//! - in (stdin): `{"t":"state","state":{…}}` (everything to draw, see [`State`]), `{"t":"raise"}`, `{"t":"askKill"}`,
//!   `{"t":"open","panel":"settings"|"info"|""}`
//!   `{"t":"appRows","rows":[…],"ack":n}` (the app shown in Apps, see [`apps`])
//! - out (stdout): intents, see [`wire`].
slint::include_modules!();

pub mod apps;
pub mod screen;

use screen::Screen;
use serde::Deserialize;
use serde_json::{json, Value};
use slint::{ComponentHandle, Image, Model, ModelRc, Rgba8Pixel, SharedPixelBuffer, SharedString, StyledText, VecModel};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatJ { pub id: String, pub name: String, pub avatar: String, pub preview: String, pub time: String, pub unread: i32, pub state: String }

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct CallJ { pub name: String, pub line: String, pub state: String, pub detail: String }

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplyJ { pub who: String, pub text: String, #[serde(default)] pub key: String }

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
pub struct JumpJ { pub key: String, pub index: i32, pub tick: i32 }

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MsgJ {
    pub key: String, pub kind: String, pub who: String, pub text: String, pub time: String, pub live: bool, pub tone: String,
    pub files: Vec<String>, pub images: Vec<String>, pub reply: ReplyJ, pub calls: Vec<CallJ>, pub group_start: bool, pub group_end: bool,
    pub file: FileJ,
}

/// A file the agent sent (id empty: none).
#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct FileJ { pub id: String, pub name: String, pub size: String, pub state: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AskJ { pub id: String, pub kind: String, pub title: String, pub body: String, pub options: Vec<String> }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerJ { pub name: String, pub detail: String, pub state: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct LinkJ { pub id: String, pub name: String, pub address: String, pub computer: String, pub state: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AttachmentJ { pub name: String, pub path: String, pub image: bool }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ReplyingJ { pub key: String, pub who: String, pub text: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct WorkerViewJ { pub name: String, pub state: String, pub detail: String }

/// An agent's desktop in the list, or (with what follows `note`) the one shown.
#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DeskJ {
    pub id: String, pub name: String, pub state: String, pub note: String,
    pub error: String, pub mine: bool, pub held: String,
    /// The unix socket its screen comes over (empty: none now).
    pub socket: String,
}

/// Everything the window shows (src/view.ts builds it).
/// An app in the list; the app shown; a toast over it.
#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
/// accent: the app's own colour, "#rrggbb" ("": the window's).
pub struct AppItemJ { pub id: String, pub link: String, pub name: String, pub icon: String, pub status: String, pub pinned: bool, pub problem: bool, pub accent: String, pub tag: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
/// A main agent's group of the apps: `apps` are its own by their `link`. avatar: a file ("": its initial).
pub struct AppGroupJ { pub link: String, pub name: String, pub avatar: String, pub available: bool, pub note: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct AppHeadJ { pub id: String, pub link: String, pub name: String, pub status: String, pub pinned: bool, pub agent: String, pub note: String, pub error: String, pub loading: bool, pub accent: String, pub accent_fg: String }

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ToastJ { pub text: String, pub tone: String }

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
    /// This computer's permission level ("" = not known: no row), whether the daemon runs with it yet, and why not.
    pub level: String,
    pub level_pending: bool,
    pub level_error: String,
    pub unavailable_message: String,
    /// "light" | "dark" (resolved), and the setting ("system" | "light" | "dark").
    pub theme: String,
    pub theme_setting: String,
    pub show_internal: bool,
    pub attachments: Vec<AttachmentJ>,
    pub replying: ReplyingJ,
    #[serde(default)]
    pub jump: JumpJ,
    pub worker_view: WorkerViewJ,
    pub desks: Vec<DeskJ>,
    pub desk_hint: String,
    pub desk: DeskJ,
    /// "en" | "zh-TW" | "zh-CN" | "ja" (resolved), and the setting ("system" | one of them).
    pub lang: String,
    pub lang_setting: String,
    /// The family to draw with; the setting ("" = the system's); the families to choose from; the text size.
    pub font_family: String,
    pub font_setting: String,
    pub fonts: Vec<String>,
    pub font_size: f32,
    pub side_width: f32,
    pub info_width: f32,
    /// "chats" | "apps": what the left column lists. The main agent's apps, the one shown (its rows come apart, as
    /// `appRows`), its toasts, and what to say when none is shown.
    pub mode: String,
    pub apps: Vec<AppItemJ>,
    pub app_groups: Vec<AppGroupJ>,
    pub app: AppHeadJ,
    pub app_toasts: Vec<ToastJ>,
    pub apps_hint: String,
    pub too_deep: String,
}

/// Pictures (attachments, sent images) decoded and shrunk off the UI thread, by path.
#[derive(Default)]
struct Thumbs {
    ready: HashMap<String, Option<Image>>,
    loading: HashSet<String>,
}

/// What the window keeps between states: the conversation's rows (updated in place, so the list keeps its scroll
/// position), which chat they belong to, loaded avatars and pictures, and which tool runs are opened.
pub struct Ui {
    pub window: AppWindow,
    messages: Rc<VecModel<Msg>>,
    shown: RefCell<(String, Vec<MsgJ>)>,
    avatars: RefCell<HashMap<String, Image>>,
    thumbs: RefCell<Thumbs>,
    expanded: RefCell<HashSet<String>>,
    last: RefCell<State>,
    /// The desktop shown, by its socket.
    screen: RefCell<(String, Option<Screen>)>,
    lang: RefCell<String>,
    /// The monospace family for code, for this (UI family, language).
    mono: RefCell<(String, String)>,
    /// Decoded pictures from the worker threads, waiting for the UI thread.
    decoded: Arc<Mutex<Vec<(String, Option<SharedPixelBuffer<Rgba8Pixel>>)>>>,
    /// The rows of the app shown.
    pub apps: Rc<apps::AppRows>,
}

/// Markdown for Slint's StyledText, which has no code blocks, headings, quotes, rules, images, tables or HTML: those
/// become what it does have (code lines as inline code, headings bold, quotes behind a bar, images as links; a
/// message's tables and code blocks are drawn apart, [`split_parts`]). Whatever it still refuses is shown as plain
/// text.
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
        let l = if let Some(h) = t.strip_prefix('#') {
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
        out.push(inline(&l));
    }
    out.join("\n")
}

/// What a click on a piece of inline code reports through `link-clicked`, before the code (our patch of Slint,
/// patch-slint.sh: `CODE_LINK` in its textlayout/sharedparley.rs).
pub const CODE_LINK: &str = "uniqlaw-code:";

/// The code of a click on inline code (None: a real link).
pub fn clicked_code(link: &str) -> Option<&str> { link.strip_prefix(CODE_LINK) }

/// Characters that end an address written bare in a sentence without a space: CJK and full-width punctuation, and
/// curly quotes (the same ranges as `INLINE` in packages/console/src/app/md-parse.ts; packages/console/test/md-cases.json holds the
/// two together).
fn url_stop(c: char) -> bool { matches!(c, '\u{3000}'..='\u{303f}' | '\u{ff00}'..='\u{ff65}' | '\u{2018}'..='\u{201f}') }

/// Where the address that starts at `i` ends, when one starts there (`http://` or `https://`): md-parse.ts's rule
/// for a bare address. It ends before a space, `<>()` or CJK punctuation, and the punctuation of the sentence
/// around it is not part of it.
fn url_end(l: &str, i: usize) -> Option<usize> {
    let rest = &l[i..];
    let scheme = if rest.starts_with("https://") { 8 } else if rest.starts_with("http://") { 7 } else { return None };
    let mut end = rest.char_indices().find(|(_, c)| c.is_whitespace() || matches!(c, '<' | '>' | '(' | ')') || url_stop(*c)).map_or(rest.len(), |(k, _)| k);
    while let Some(c) = rest[scheme..end].chars().next_back() {
        if !matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '\'' | '"' | ']' | '*') { break; }
        end -= c.len_utf8();
    }
    // An address that is all of what `_…_`, `__…__` or `~~…~~` holds: the closing marks are not part of it (in
    // md-parse.ts the emphasis is matched first, as it starts before the address).
    let before = &l[..i];
    for mark in ["__", "_", "~~"] {
        let Some(outside) = before.strip_suffix(mark) else { continue };
        let Some(inside) = rest[scheme..end].strip_suffix(mark) else { continue };
        let c = mark.chars().next().unwrap_or('_');
        // (a mark after a backslash is a character, and one after a word opens nothing)
        if outside.chars().next_back().is_some_and(|p| p.is_alphanumeric() || p == c || p == '\\') || inside.contains(c) || inside.is_empty() { continue; }
        // What follows the closing marks is not a word (else it is no emphasis: "_https://a/b_c").
        if c == '_' && rest[end..].chars().next().is_some_and(char::is_alphanumeric) { continue; }
        end -= mark.len();
        break;
    }
    (rest[scheme..end].chars().count() >= 2).then_some(i + end)
}

/// One line of markdown for Slint: a tag-looking `<x` outside code becomes text, a bare address becomes a link
/// (`<address>`), an image a link. Inline code stays as written: Slint draws it in a fixed-width font, and our patch of
/// Slint (patch-slint.sh) gives it the links' colour, takes the capsule from under it and reports a click on it.
pub fn inline(l: &str) -> String {
    let l = &l.replace("![", "[");
    let b = l.as_bytes();
    let run = |i: usize| b[i..].iter().take_while(|&&c| c == b'`').count();
    let mut out = String::with_capacity(l.len() + 8);
    let mut i = 0;
    // Inside the words of a link written as markdown (`[words](address)`) up to here: an address there is its words.
    let mut words_until = 0;
    while i < b.len() {
        if b[i] == b'`' {
            let n = run(i);
            let mut j = i + n;
            let mut close = None;
            while j < b.len() {
                if b[j] == b'`' { let m = run(j); if m == n { close = Some(j); break; } j += m; } else { j += 1; }
            }
            let Some(j) = close else { out.push_str(&l[i..i + n]); i += n; continue };
            let mut body = &l[i + n..j];
            if body.len() >= 2 && body.starts_with(' ') && body.ends_with(' ') && !body.trim().is_empty() { body = &body[1..body.len() - 1]; }
            let longest = body.split(|c| c != '`').map(str::len).max().unwrap_or(0);
            let ticks = "`".repeat(longest + 1);
            // Slint reads this as markdown once more, and takes a space from each end of code that has one at both:
            // a space is put there for it to take when the code begins or ends with a backtick (kept apart from
            // the ticks around it), or has spaces of its own at both ends.
            let spaced = body.starts_with(' ') && body.ends_with(' ') && !body.trim().is_empty();
            let pad = if body.starts_with('`') || body.ends_with('`') || spaced { " " } else { "" };
            out.push_str(&format!("{ticks}{pad}{body}{pad}{ticks}"));
            i = j + n;
            continue;
        }
        if b[i] == b'[' && i >= words_until {
            if let Some(k) = l[i + 1..].find("](").filter(|k| !l[i + 1..i + 1 + k].contains('[')) { words_until = i + 1 + k; }
        }
        // A markdown link's address, as it is.
        if b[i] == b']' && b.get(i + 1) == Some(&b'(') && i == words_until && i > 0 {
            if let Some(k) = l[i..].find(')') { out.push_str(&l[i..=i + k]); i += k + 1; continue; }
        }
        if b[i] == b'<' {
            // An address already written as a link (`<https://…>`), as it is.
            if let Some(e) = url_end(l, i + 1).filter(|e| b.get(*e) == Some(&b'>')) { out.push_str(&l[i..=e]); i = e + 1; continue; }
            if b.get(i + 1).is_some_and(|n| n.is_ascii_alphabetic() || *n == b'/' || *n == b'!') { out.push_str("\\<"); i += 1; continue; }
        }
        if b[i] == b'h' && i >= words_until {
            if let Some(e) = url_end(l, i) { out.push('<'); out.push_str(&l[i..e]); out.push('>'); i = e; continue; }
        }
        let c = l[i..].chars().next().unwrap_or(' ');
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// Room for the time at the end of a message's words: a space (where the line may break) and figure spaces, which
/// don't break and are as wide as a digit of the text (the time is digits at 12/15 of the text's size, plus a gap, plus
/// the writing dots of a live reply).
pub fn time_room(time: &str, live: bool) -> String {
    let w = time.chars().count() as f32 * 0.6 * 12. + 10. + if live { 24. } else { 0. };
    format!(" {}", "\u{2007}".repeat((w / (0.55 * 15.)).ceil() as usize))
}

/// A message's text split where fenced code blocks start and end: (code, its text, the fence's language). A block
/// still open (the message is streaming) runs to the end.
pub fn split_code(s: &str) -> Vec<(bool, String, String)> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut fence: Option<(char, usize, String)> = None;
    let words = |out: &mut Vec<(bool, String, String)>, cur: &mut String| {
        let w = cur.trim_matches('\n');
        if !w.trim().is_empty() { out.push((false, w.to_string(), String::new())); }
        cur.clear();
    };
    for line in s.split('\n') {
        let t = line.trim_start();
        if let Some((ch, n, _)) = &fence {
            let (ch, n) = (*ch, *n);
            if t.trim_end().len() >= n && t.trim_end().chars().all(|c| c == ch) {
                let (_, _, lang) = fence.take().unwrap_or_default();
                cur.pop();
                out.push((true, std::mem::take(&mut cur), lang));
            } else {
                cur.push_str(line);
                cur.push('\n');
            }
            continue;
        }
        if t.starts_with("```") || t.starts_with("~~~") {
            words(&mut out, &mut cur);
            let ch = t.chars().next().unwrap_or('`');
            let n = t.chars().take_while(|c| *c == ch).count();
            fence = Some((ch, n, t[n..].trim().to_string()));
            continue;
        }
        cur.push_str(line);
        cur.push('\n');
    }
    match fence {
        Some((_, _, lang)) => { cur.pop(); out.push((true, cur, lang)) }
        None => words(&mut out, &mut cur),
    }
    out
}

/// A table of a message: how each column is aligned ("" | "center" | "right"), the head's cells and the rows'
/// (markdown of one line each; every row has as many cells as the head).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TableP { pub align: Vec<String>, pub head: Vec<String>, pub rows: Vec<Vec<String>> }

/// A piece of a message: words (markdown), a fenced code block, or a table.
#[derive(Debug, Clone, PartialEq)]
pub enum Piece { Words(String), Code { text: String, lang: String }, Table(TableP) }

/// The line under a table's head (`|:--|--:|`): md-parse.ts's `TABLE_SEP`.
fn table_sep(line: &str) -> bool {
    let t = line.trim();
    let t = t.strip_prefix('|').unwrap_or(t);
    let t = t.strip_suffix('|').unwrap_or(t);
    !t.is_empty() && t.split('|').all(|c| {
        let c = c.trim();
        let c = c.strip_prefix(':').unwrap_or(c);
        let c = c.strip_suffix(':').unwrap_or(c);
        !c.is_empty() && c.bytes().all(|x| x == b'-')
    })
}

/// A table row's cells (md-parse.ts's `cells`): `\|` is a bar inside a cell.
fn table_cells(line: &str) -> Vec<String> {
    let t = line.trim();
    let t = t.strip_prefix('|').unwrap_or(t);
    let t = t.strip_suffix('|').unwrap_or(t);
    let mut out = vec![String::new()];
    let mut prev = ' ';
    for c in t.chars() {
        if c == '|' && prev != '\\' { out.push(String::new()); } else { if c == '|' { out.last_mut().unwrap().pop(); } out.last_mut().unwrap().push(c); }
        prev = c;
    }
    out.into_iter().map(|c| c.trim().to_string()).collect()
}

/// A message's text as the pieces the window draws apart: words, fenced code blocks ([`split_code`]) and tables. A
/// table is where md-parse.ts sees one: a line with a `|` over a line of dashes, then the lines with a `|`.
pub fn split_parts(s: &str) -> Vec<Piece> {
    let mut out = Vec::new();
    for (code, text, lang) in split_code(s) {
        if code { out.push(Piece::Code { text, lang }); continue; }
        let lines: Vec<&str> = text.split('\n').collect();
        let mut words: Vec<&str> = Vec::new();
        let flush = |out: &mut Vec<Piece>, words: &mut Vec<&str>| {
            let w = words.join("\n");
            let w = w.trim_matches('\n');
            if !w.trim().is_empty() { out.push(Piece::Words(w.to_string())); }
            words.clear();
        };
        let mut i = 0;
        while i < lines.len() {
            let (line, t) = (lines[i], lines[i].trim_start());
            let head = line.contains('|') && lines.get(i + 1).is_some_and(|n| table_sep(n))
                // A heading or a quote comes first, as in md-parse.ts.
                && !(line.len() - t.len() <= 3 && (t.starts_with('>') || t.trim_start_matches('#').starts_with(char::is_whitespace) && t.starts_with('#')));
            if !head { words.push(line); i += 1; continue; }
            flush(&mut out, &mut words);
            let head = table_cells(line);
            let marks = table_cells(lines[i + 1]);
            let align = (0..head.len()).map(|k| match marks.get(k) {
                Some(m) if m.starts_with(':') && m.ends_with(':') => "center",
                Some(m) if m.ends_with(':') => "right",
                _ => "",
            }.to_string()).collect();
            i += 2;
            let mut rows = Vec::new();
            while i < lines.len() && lines[i].contains('|') && !lines[i].trim().is_empty() {
                let mut r = table_cells(lines[i]);
                r.resize(head.len(), String::new());
                rows.push(r);
                i += 1;
            }
            out.push(Piece::Table(TableP { align, head, rows }));
        }
        flush(&mut out, &mut words);
    }
    out
}

/// A real monospace family for code: Slint takes `monospace` as a family's name, not the generic one, and falls
/// back to fonts of other widths. A CJK mono font (Chinese and Japanese line up too) when the UI font or the
/// language is CJK, else fontconfig's `monospace`.
fn mono_family(ui: &str, lang: &str) -> String {
    let has = |f: &str| std::process::Command::new("fc-list").args([f, "family"]).output().is_ok_and(|o| !o.stdout.trim_ascii().is_empty());
    let by_lang = match lang {
        l if l.starts_with("zh") && (l.contains("CN") || l.contains("SG") || l.contains("Hans")) => "SC",
        l if l.starts_with("zh") => "TC",
        l if l.starts_with("ja") => "JP",
        l if l.starts_with("ko") => "KR",
        _ => "",
    };
    let mut tries = Vec::new();
    if ui.contains("Sans CJK") { tries.push(ui.replace("Sans CJK", "Sans Mono CJK")); }
    if !by_lang.is_empty() { tries.push(format!("Noto Sans Mono CJK {by_lang}")); }
    if let Some(f) = tries.into_iter().find(|f| has(f)) { return f; }
    std::process::Command::new("fc-match").args(["-f", "%{family[0]}", "monospace"]).output().ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string()).filter(|f| !f.is_empty())
        .unwrap_or_else(|| if cfg!(target_os = "macos") { "Menlo" } else if cfg!(windows) { "Consolas" } else { "DejaVu Sans Mono" }.into())
}

pub(crate) fn md(s: &str) -> StyledText {
    StyledText::from_markdown(&slint_markdown(s)).or_else(|_| StyledText::from_markdown(s)).unwrap_or_else(|_| StyledText::from_plain_text(s))
}

/// The message box's text with the selection (UTF-8 byte offsets `anchor`..`cursor`) marked with `mark` on both
/// sides, or unmarked when it already is; without a selection, an empty pair at the cursor. Returns the text and the
/// selection to restore.
pub fn wrap_selection(text: &str, anchor: usize, cursor: usize, mark: &str) -> (String, usize, usize) {
    let clamp = |i: usize| { let mut i = i.min(text.len()); while !text.is_char_boundary(i) { i -= 1; } i };
    let (a, b) = (clamp(anchor.min(cursor)), clamp(anchor.max(cursor)));
    let n = mark.len();
    // Already marked just outside the selection: unmark.
    if a >= n && text[..a].ends_with(mark) && text[b..].starts_with(mark) {
        let t = format!("{}{}{}", &text[..a - n], &text[a..b], &text[b + n..]);
        return (t, a - n, b - n);
    }
    // The selection includes the marks: unmark.
    if b - a >= 2 * n && text[a..b].starts_with(mark) && text[a..b].ends_with(mark) {
        let t = format!("{}{}{}", &text[..a], &text[a + n..b - n], &text[b..]);
        return (t, a, b - 2 * n);
    }
    // Marks hug the words: spaces at the ends of the selection stay outside.
    let inner = &text[a..b];
    let lead = inner.len() - inner.trim_start().len();
    let trail = inner.len() - inner.trim_end().len();
    let (a2, b2) = if inner.trim().is_empty() { (a, b) } else { (a + lead, b - trail) };
    let t = format!("{}{mark}{}{mark}{}", &text[..a2], &text[a2..b2], &text[b2..]);
    (t, a2 + n, b2 + n)
}

#[cfg(test)]
mod tests {
    use super::{clicked_code, inline, slint_markdown, split_code, split_parts, wrap_selection, Piece, TableP};

    #[test]
    fn code_blocks_and_inline_code() {
        let parts = split_code("Run this:\n```sh\nls -la\n\necho `x`\n```\nthen `ok`.");
        assert_eq!(parts, vec![(false, "Run this:".into(), String::new()), (true, "ls -la\n\necho `x`".into(), "sh".into()), (false, "then `ok`.".into(), String::new())]);
        // Still streaming: the open block runs to the end.
        assert_eq!(split_code("a\n```\nb"), vec![(false, "a".into(), String::new()), (true, "b".into(), String::new())]);
        assert_eq!(split_code("plain"), vec![(false, "plain".into(), String::new())]);
        let m = slint_markdown("use `a<b` and `` x`y ``");
        assert_eq!(m, "use `a<b` and ``x`y``");
        assert!(slint::StyledText::from_markdown(&m).is_ok(), "{m:?}");
        // Code with spaces of its own at both ends, or a backtick at one: Slint's own reading takes the space put
        // there and leaves the code as it was written.
        assert_eq!(inline("`  x  ` and `` `a` `` and ` y`"), "`  x  ` and `` `a` `` and ` y`");
        // A mark after a backslash is a character: it opens no emphasis, so the address keeps its last one.
        assert_eq!(inline("\\_https://example.com/path_"), "\\_<https://example.com/path_>");
        assert_eq!(inline("_https://example.com/path_"), "_<https://example.com/path>_");
        // What a click on code reports: the code.
        assert_eq!(clicked_code("uniqlaw-code: a<b "), Some(" a<b "));
        assert_eq!(clicked_code("https://example.com"), None);
    }
    /// The cases the web console's and the phone's parser is held to as well (packages/console/test/md-cases.json).
    #[test]
    fn the_shared_cases() {
        let cases: serde_json::Value = serde_json::from_str(include_str!("../../../console/test/md-cases.json")).unwrap();
        for c in cases["urls"].as_array().unwrap() {
            let (text, urls): (&str, Vec<&str>) = (c["text"].as_str().unwrap(), c["urls"].as_array().unwrap().iter().map(|u| u.as_str().unwrap()).collect());
            let m = inline(text);
            // The links Slint finds in what we hand it.
            let found: Vec<&str> = m.match_indices("<http").map(|(i, _)| &m[i + 1..i + m[i..].find('>').unwrap()])
                .chain(m.match_indices("](").map(|(i, _)| &m[i + 2..i + m[i..].find(')').unwrap()])).collect();
            let mut want = urls.clone();
            let mut got = found.clone();
            want.sort(); got.sort();
            assert_eq!(got, want, "{text:?} -> {m:?}");
            assert!(slint::StyledText::from_markdown(&m).is_ok(), "{m:?}");
        }
        for c in cases["tables"].as_array().unwrap() {
            let text = c["text"].as_str().unwrap();
            let list = |v: &serde_json::Value| v.as_array().unwrap().iter().map(|x| x.as_str().unwrap_or("").to_string()).collect::<Vec<_>>();
            let want: Vec<TableP> = c["tables"].as_array().unwrap().iter().map(|t| TableP { align: list(&t["align"]), head: list(&t["head"]), rows: t["rows"].as_array().unwrap().iter().map(list).collect() }).collect();
            let got: Vec<TableP> = split_parts(text).into_iter().filter_map(|p| if let Piece::Table(t) = p { Some(t) } else { None }).collect();
            assert_eq!(got, want, "{text:?}");
        }
    }
    #[test]
    fn tables_between_words_and_code() {
        let parts = split_parts("Here:\n| a | b |\n|---|--:|\n| 1 | 2 |\nafter\n```\n| x | y |\n|---|---|\n```");
        assert_eq!(parts, vec![
            Piece::Words("Here:".into()),
            Piece::Table(TableP { align: vec!["".into(), "right".into()], head: vec!["a".into(), "b".into()], rows: vec![vec!["1".into(), "2".into()]] }),
            Piece::Words("after".into()),
            Piece::Code { text: "| x | y |\n|---|---|".into(), lang: String::new() },
        ]);
        // Still streaming: the head alone is words until the line under it is there.
        assert_eq!(split_parts("| a | b |"), vec![Piece::Words("| a | b |".into())]);
        assert_eq!(split_parts("| a | b |\n|--"), vec![Piece::Table(TableP { align: vec!["".into(), "".into()], head: vec!["a".into(), "b".into()], rows: vec![] })]);
    }
    #[test]
    fn addresses_become_links() {
        assert_eq!(inline("see https://example.com/a?b=1, ok"), "see <https://example.com/a?b=1>, ok");
        // Already links: left as they are.
        assert_eq!(inline("[docs](https://example.com) and <https://example.com/x>"), "[docs](https://example.com) and <https://example.com/x>");
        assert_eq!(inline("[https://a.example](https://b.example)"), "[https://a.example](https://b.example)");
        // In code it is code.
        assert_eq!(inline("`https://example.com`"), "`https://example.com`");
        // Chinese punctuation ends it; emphasis around it stays emphasis.
        assert_eq!(inline("在 https://example.com/頁面，然後"), "在 <https://example.com/頁面>，然後");
        assert_eq!(inline("**https://example.com**"), "**<https://example.com>**");
    }
    #[test]
    fn markdown_slint_can_draw() {
        for s in ["a\n```js\nlet x = `y`;\n  z()\n```\nb", "# Head\ntext", "> quoted", "---", "![pic](x.png)", "<b>x</b> and a < b", "    indented", "**ok** `code`\n- a\n- b", "go to https://example.com/x_y_z now", "<https://example.com>"] {
            let m = slint_markdown(s);
            assert!(slint::StyledText::from_markdown(&m).is_ok(), "{s:?} -> {m:?}");
        }
        assert_eq!(slint_markdown("# Title"), "**Title**");
        assert_eq!(slint_markdown("```\nx\n```"), "`x`  ");
    }
    #[test]
    fn formatting_marks() {
        assert_eq!(wrap_selection("say hi now", 4, 6, "**"), ("say **hi** now".into(), 6, 8));
        // Backwards selection, and again: unmarked.
        assert_eq!(wrap_selection("say **hi** now", 8, 6, "**"), ("say hi now".into(), 4, 6));
        assert_eq!(wrap_selection("say **hi** now", 4, 10, "**"), ("say hi now".into(), 4, 6));
        // Spaces stay outside; multi-byte text.
        assert_eq!(wrap_selection("說 你好 吧", 3, 11, "_"), ("說 _你好_ 吧".into(), 5, 11));
        // No selection: a pair at the cursor.
        assert_eq!(wrap_selection("ab", 1, 1, "`"), ("a``b".into(), 2, 2));
    }
}
fn model<T: Clone + 'static>(v: Vec<T>) -> ModelRc<T> { ModelRc::new(VecModel::from(v)) }
fn initial(name: &str) -> SharedString { name.chars().find(|c| !c.is_whitespace()).map(|c| c.to_uppercase().collect::<String>()).unwrap_or_default().into() }

/// Largest side of a thumbnail, in pixels (pictures in bubbles are at most 240 logical px wide; HiDPI doubles).
const THUMB: u32 = 480;

fn decode(path: &str) -> Option<SharedPixelBuffer<Rgba8Pixel>> {
    let img = image::ImageReader::open(path).ok()?.with_guessed_format().ok()?.decode().ok()?;
    let img = if img.width() > THUMB || img.height() > THUMB { img.thumbnail(THUMB, THUMB) } else { img };
    let rgba = img.to_rgba8();
    Some(SharedPixelBuffer::clone_from_slice(rgba.as_raw(), rgba.width(), rgba.height()))
}

thread_local! {
    /// Draws the last state again (set by [`wire`]): pictures decoded on a thread come back through it.
    static UI_REDRAW: RefCell<Option<Box<dyn Fn()>>> = const { RefCell::new(None) };
}

impl Ui {
    pub fn new(window: AppWindow) -> Rc<Self> {
        let messages = Rc::new(VecModel::<Msg>::default());
        window.set_messages(ModelRc::from(messages.clone()));
        let apps = apps::AppRows::new(&window);
        Rc::new(Ui { apps, window, messages, shown: RefCell::new((String::from("\u{0}"), vec![])), avatars: RefCell::new(HashMap::new()),
            thumbs: RefCell::new(Thumbs::default()), expanded: RefCell::new(HashSet::new()), last: RefCell::new(State::default()), screen: RefCell::new((String::new(), None)),
            lang: RefCell::new(String::from("\u{0}")), mono: RefCell::new((String::from("\u{0}"), String::new())), decoded: Arc::new(Mutex::new(Vec::new())) })
    }

    fn avatar(&self, path: &str) -> Option<Image> {
        if path.is_empty() { return None; }
        let mut cache = self.avatars.borrow_mut();
        if let Some(i) = cache.get(path) { return Some(i.clone()); }
        let img = Image::load_from_path(std::path::Path::new(path)).ok()?;
        cache.insert(path.to_string(), img.clone());
        Some(img)
    }

    /// A picture's thumbnail when it is decoded; otherwise its decoding starts (on a thread) and the state is drawn
    /// again when it is done.
    fn thumb(&self, path: &str) -> Option<Image> {
        if path.is_empty() { return None; }
        let mut t = self.thumbs.borrow_mut();
        if let Some(i) = t.ready.get(path) { return i.clone(); }
        if t.loading.insert(path.to_string()) {
            let (p, out, weak) = (path.to_string(), self.decoded.clone(), self.window.as_weak());
            std::thread::spawn(move || {
                let buf = decode(&p);
                out.lock().unwrap().push((p, buf));
                let _ = weak.upgrade_in_event_loop(|_| { UI_REDRAW.with(|f| if let Some(f) = f.borrow().as_ref() { f() }); });
            });
        }
        None
    }

    /// Waits (tests) until every picture asked for is decoded, and draws again.
    pub fn settle_pictures(self: &Rc<Self>) {
        for _ in 0..200 {
            if self.thumbs.borrow().loading.len() == self.decoded.lock().unwrap().len() { break; }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        self.redraw();
    }

    /// Pictures decoded since: into the cache.
    fn take_decoded(&self) {
        let done: Vec<_> = std::mem::take(&mut *self.decoded.lock().unwrap());
        let mut t = self.thumbs.borrow_mut();
        for (p, buf) in done { t.loading.remove(&p); t.ready.insert(p, buf.map(Image::from_rgba8)); }
    }

    fn msg(&self, m: &MsgJ, fresh: bool) -> Msg {
        let images: Vec<Image> = m.images.iter().filter_map(|p| self.thumb(p)).collect();
        let running = m.calls.last().is_some_and(|c| c.state == "run");
        // Words, code blocks and tables.
        let pieces = split_parts(&m.text);
        let last = pieces.len();
        // The time goes in the last line of words when it fits there (like Telegram): room for it is kept at the end
        // of the words, which wraps to a line of its own when the line is full; the time is drawn over that room.
        let time_inline = (m.group_end || m.live) && matches!(pieces.last(), Some(Piece::Words(_)));
        let words = |mdx: &str, plain: &str| StyledText::from_markdown(mdx).or_else(|_| StyledText::from_markdown(plain)).unwrap_or_else(|_| StyledText::from_plain_text(plain));
        let mut parts: Vec<Part> = pieces.into_iter().enumerate().map(|(i, piece)| match piece {
            Piece::Code { text, lang } => Part { code: true, text: StyledText::from_plain_text(&text), raw: text.into(), lang: lang.into(), ..Default::default() },
            Piece::Words(t) => {
                let mut mdx = slint_markdown(&t);
                if time_inline && i + 1 == last { mdx.push_str(&time_room(&m.time, m.live)); }
                Part { text: words(&mdx, &t), raw: t.into(), ..Default::default() }
            }
            Piece::Table(t) => {
                let cell = |text: &str, row: usize, col: usize| {
                    let mdx = inline(text);
                    // The head in bold (unless its own marks would end ours).
                    let mdx = if row == 0 && !text.is_empty() && !text.contains('*') { format!("**{mdx}**") } else { mdx };
                    Cell { text: words(&mdx, text), raw: text.into(), row: row as i32, col: col as i32, head: row == 0, align: t.align.get(col).cloned().unwrap_or_default().into() }
                };
                let cells: Vec<Cell> = std::iter::once(&t.head).chain(t.rows.iter()).enumerate()
                    .flat_map(|(r, row)| row.iter().enumerate().map(move |(c, text)| (r, c, text))).map(|(r, c, text)| cell(text, r, c)).collect();
                let raw = std::iter::once(&t.head).chain(t.rows.iter()).map(|r| r.join("\t")).collect::<Vec<_>>().join("\n");
                Part { table: true, cells: model(cells), raw: raw.into(), ..Default::default() }
            }
        }).collect();
        if parts.is_empty() && m.files.is_empty() && m.images.is_empty() && m.file.id.is_empty() { parts.push(Part::default()); }
        Msg { key: m.key.as_str().into(), kind: m.kind.as_str().into(), who: m.who.as_str().into(), text: md(&m.text), plain: m.text.as_str().into(),
            time: m.time.as_str().into(), live: m.live, tone: m.tone.as_str().into(), files: m.files.join(" · ").into(),
            has_text: !m.text.trim().is_empty(), images: model(images),
            reply_who: m.reply.who.as_str().into(), reply_text: m.reply.text.replace('\n', " ").into(), reply_key: m.reply.key.as_str().into(),
            calls: model(m.calls.iter().map(|c| Call { name: c.name.as_str().into(), line: c.line.as_str().into(), state: c.state.as_str().into(), detail: c.detail.as_str().into() }).collect()),
            expanded: self.expanded.borrow().contains(&m.key), running,
            group_start: m.group_start, group_end: m.group_end, fresh, parts: model(parts), time_inline,
            file_id: m.file.id.as_str().into(), file_name: m.file.name.as_str().into(), file_size: m.file.size.as_str().into(), file_state: m.file.state.as_str().into() }
    }

    fn chat_item(&self, c: &ChatJ) -> ChatItem {
        let av = self.avatar(&c.avatar);
        ChatItem { id: c.id.as_str().into(), name: c.name.as_str().into(), initial: initial(&c.name), has_avatar: av.is_some(), avatar: av.unwrap_or_default(),
            preview: c.preview.as_str().into(), time: c.time.as_str().into(), unread: c.unread, state: c.state.as_str().into() }
    }

    /// Connects to the screen the state names, or ends the one before.
    fn show_screen(&self, path: &str) {
        let mut s = self.screen.borrow_mut();
        if s.0 == path { return; }
        // (The old one's pictures must not come after this: they carry their path.)
        *s = (path.to_string(), None);
        let w = &self.window;
        w.set_desk_live(false);
        w.set_desk_frame(Image::default());
        w.set_desk_clip("".into());
        w.set_desk_socket(path.into());
        if path.is_empty() { return; }
        let (weak, mine) = (w.as_weak(), SharedString::from(path));
        let on = move |e: screen::Event| {
            let mine = mine.clone();
            let _ = weak.upgrade_in_event_loop(move |w| {
                if w.get_desk_socket() != mine { return; }
                match e {
                    screen::Event::Frame { picture, done } => { w.set_desk_frame(Image::from_rgba8(picture)); w.set_desk_live(true); drop(done); }
                    screen::Event::Clip(t) => w.set_desk_clip(t.into()),
                }
            });
        };
        match Screen::open(path, on) { Ok(x) => s.1 = Some(x), Err(e) => eprintln!("uniqlaw-window: the desktop's screen: {e}") }
    }
    fn with_screen<T>(&self, f: impl FnOnce(&mut Screen) -> T) -> Option<T> { self.screen.borrow_mut().1.as_mut().map(f) }

    /// Draws a state.
    pub fn apply(self: &Rc<Self>, s: &State) {
        let w = &self.window;
        // The language first: the words drawn from now on are in it.
        if *self.lang.borrow() != s.lang {
            *self.lang.borrow_mut() = s.lang.clone();
            let _ = slint::select_bundled_translation(&s.lang.replace('-', "_"));
        }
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
        w.set_streaming(s.messages.last().is_some_and(|m| m.live));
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
        w.set_level(s.level.as_str().into());
        w.set_level_pending(s.level_pending);
        w.set_level_error(s.level_error.as_str().into());
        w.set_unavailable_message(s.unavailable_message.as_str().into());
        w.global::<Theme>().set_dark(s.theme != "light");
        let size = if s.font_size > 0. { s.font_size } else { 14. };
        w.global::<Theme>().set_k(size / 14.);
        let key = format!("{}|{}", s.font_family, s.lang);
        if self.mono.borrow().0 != key { *self.mono.borrow_mut() = (key.clone(), mono_family(&s.font_family, &s.lang)); }
        w.global::<Theme>().set_mono(self.mono.borrow().1.as_str().into());
        w.set_font_size(size as i32);
        w.set_font_family(s.font_family.as_str().into());
        // The font list: the system's first (named in this language), then the families.
        let mut fonts = vec![w.global::<Words>().invoke_system_font()];
        fonts.extend(s.fonts.iter().map(|f| SharedString::from(f.as_str())));
        w.set_font_index(if s.font_setting.is_empty() { 0 } else { s.fonts.iter().position(|f| *f == s.font_setting).map(|i| i as i32 + 1).unwrap_or(0) });
        w.set_fonts(model(fonts));
        w.set_theme_setting(if s.theme_setting.is_empty() { "system".into() } else { s.theme_setting.as_str().into() });
        w.set_lang_setting(if s.lang_setting.is_empty() { "system".into() } else { s.lang_setting.as_str().into() });
        w.set_show_internal(s.show_internal);
        w.set_attachments(model(s.attachments.iter().map(|a| {
            let thumb = if a.image { self.thumb(&a.path) } else { None };
            Attachment { name: a.name.as_str().into(), has_thumb: thumb.is_some(), thumb: thumb.unwrap_or_default() }
        }).collect()));
        w.set_reply_who(s.replying.who.as_str().into());
        w.set_reply_text(s.replying.text.replace('\n', " ").into());
        w.set_lit_key(s.jump.key.as_str().into());
        if s.jump.tick != w.get_jump_tick() { w.set_jump_index(s.jump.index); w.set_jump_tick(s.jump.tick); }
        w.set_worker_open(s.worker_view.name.as_str().into());
        w.set_worker_state(s.worker_view.state.as_str().into());
        w.set_worker_detail(s.worker_view.detail.as_str().into());
        w.set_desks(model(s.desks.iter().map(|d| DeskRow { id: d.id.as_str().into(), name: d.name.as_str().into(), state: d.state.as_str().into(), note: d.note.as_str().into() }).collect()));
        w.set_desk_hint(s.desk_hint.as_str().into());
        self.show_screen(&s.desk.socket);
        let d = &s.desk;
        w.set_desk(DeskView { id: d.id.as_str().into(), name: d.name.as_str().into(), state: d.state.as_str().into(), note: d.note.as_str().into(), error: d.error.as_str().into(), mine: d.mine, held: d.held.as_str().into() });
        w.set_mode(if s.mode == "apps" { "apps".into() } else { "chats".into() });
        // Every main agent's apps, a group each.
        w.set_app_groups(model(s.app_groups.iter().map(|g| {
            let av = self.avatar(&g.avatar);
            AppGroup { link: g.link.as_str().into(), name: g.name.as_str().into(), initial: initial(&g.name), has_avatar: av.is_some(), avatar: av.unwrap_or_default(),
                available: g.available, note: g.note.as_str().into(),
                apps: model(s.apps.iter().filter(|a| a.link == g.link).map(|a| AppItem { id: a.id.as_str().into(), link: a.link.as_str().into(), name: a.name.as_str().into(), initial: initial(&a.name),
                    icon: a.icon.as_str().into(), status: a.status.as_str().into(), pinned: a.pinned, problem: a.problem, tag: a.tag.as_str().into(), own: apps::color(&a.accent).is_some(),
                    accent: apps::color(&a.accent).unwrap_or_default() }).collect()) }
        }).collect()));
        w.set_apps_any(!s.apps.is_empty() || s.app_groups.len() > 1);
        let a = &s.app;
        if a.id.is_empty() { w.set_app_deleting(false); }
        w.set_app_open(AppHead { id: a.id.as_str().into(), link: a.link.as_str().into(), name: a.name.as_str().into(), status: a.status.as_str().into(), pinned: a.pinned, agent: a.agent.as_str().into(),
            note: a.note.as_str().into(), error: a.error.as_str().into(), loading: a.loading });
        // The app's own colour, for everything inside it.
        let tree = w.global::<AppTree>();
        let own = apps::color(&a.accent);
        tree.set_own(own.is_some());
        tree.set_own_accent(own.unwrap_or_default());
        tree.set_own_fg(apps::color(&a.accent_fg).unwrap_or_default());
        w.set_app_toasts(model(s.app_toasts.iter().map(|t| AppToast { text: t.text.as_str().into(), tone: t.tone.as_str().into() }).collect()));
        w.set_apps_hint(s.apps_hint.as_str().into());
        if !s.too_deep.is_empty() { w.global::<AppTree>().set_too_deep(s.too_deep.as_str().into()); }
        if s.side_width > 0. { w.set_side_width(s.side_width.clamp(220., 480.)); }
        if s.info_width > 0. { w.set_info_width(s.info_width.clamp(260., 480.)); }
        let chat_key = if s.worker_view.name.is_empty() { s.current.clone() } else { format!("worker:{}", s.worker_view.name) };
        self.apply_messages(&chat_key, &s.messages);
        *self.last.borrow_mut() = s.clone();
    }

    /// Draws the last state again, with the pictures decoded since.
    fn redraw(self: &Rc<Self>) {
        self.take_decoded();
        // Rows with pictures are rebuilt (their data didn't change, so the usual comparison would skip them).
        {
            let shown = self.shown.borrow();
            for (i, r) in shown.1.iter().enumerate() {
                if !r.images.is_empty() { self.messages.set_row_data(i, self.msg(r, false)); }
            }
        }
        let s = self.last.borrow().clone();
        self.apply(&s);
        // Pictures make rows taller: the newest stay in view when they were.
        if self.window.get_at_bottom() {
            let weak = self.window.as_weak();
            slint::Timer::single_shot(std::time::Duration::from_millis(30), move || {
                if let Some(w) = weak.upgrade() { w.set_scroll_tick(w.get_scroll_tick() + 1); }
            });
        }
    }

    /// The conversation: rows already shown are updated in place and new ones appended, so the list keeps its place;
    /// another chat (or a history that no longer starts the same) replaces them. The newest stay in view when they
    /// were, and after a message of the person's own. New rows fade in.
    fn apply_messages(self: &Rc<Self>, chat: &str, rows: &[MsgJ]) {
        let mut shown = self.shown.borrow_mut();
        let same_chat = shown.0 == chat;
        let keys_match = same_chat && shown.1.len() <= rows.len() && shown.1.iter().zip(rows).all(|(a, b)| a.key == b.key);
        let at_bottom = self.window.get_at_bottom();
        let mut scroll = !same_chat;
        let mut fresh: Vec<String> = Vec::new();
        if keys_match {
            for (i, (old, new)) in shown.1.iter().zip(rows).enumerate() {
                if old != new { self.messages.set_row_data(i, self.msg(new, false)); }
            }
            let added = &rows[shown.1.len()..];
            for r in added { self.messages.push(self.msg(r, true)); fresh.push(r.key.clone()); }
            if !added.is_empty() && (at_bottom || added.iter().any(|r| r.kind == "me")) { scroll = true; }
            if added.is_empty() && at_bottom && shown.1.last() != rows.last() { scroll = true; }
        } else {
            // Another chat opened: its newest rows fade in.
            let from = if same_chat { rows.len() } else { rows.len().saturating_sub(12) };
            self.messages.set_vec(rows.iter().enumerate().map(|(i, r)| self.msg(r, i >= from)).collect::<Vec<_>>());
            fresh.extend(rows[from..].iter().map(|r| r.key.clone()));
            scroll = true;
        }
        *shown = (chat.to_string(), rows.to_vec());
        drop(shown);
        if !fresh.is_empty() {
            // Fresh only once: a row scrolled out and back (a recycled delegate) doesn't fade in again.
            let weak = Rc::downgrade(self);
            slint::Timer::single_shot(std::time::Duration::from_millis(600), move || {
                let Some(ui) = weak.upgrade() else { return };
                for i in 0..ui.messages.row_count() {
                    if let Some(mut m) = ui.messages.row_data(i) {
                        if m.fresh && fresh.iter().any(|k| *k == m.key.as_str()) { m.fresh = false; ui.messages.set_row_data(i, m); }
                    }
                }
            });
        }
        if scroll {
            // After the list has laid out the new rows.
            let weak = self.window.as_weak();
            slint::Timer::single_shot(std::time::Duration::from_millis(30), move || {
                if let Some(w) = weak.upgrade() { w.set_scroll_tick(w.get_scroll_tick() + 1); w.set_at_bottom(true); }
            });
        }
    }

    /// Opens or closes a run of tool calls.
    pub fn toggle_tools(&self, key: &str) {
        { let mut e = self.expanded.borrow_mut(); if !e.remove(key) { e.insert(key.to_string()); } }
        let shown = self.shown.borrow();
        if let Some(i) = shown.1.iter().position(|r| r.key == key) { self.messages.set_row_data(i, self.msg(&shown.1[i], false)); }
    }

    /// A line from the app process.
    pub fn command(self: &Rc<Self>, line: &str) -> Result<(), String> {
        let v: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
        match v.get("t").and_then(Value::as_str) {
            Some("state") => { let s: State = serde_json::from_value(v.get("state").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())?; self.apply(&s); }
            // The app shown in Apps, as rows; ack: the last intent about a row the app process had seen.
            Some("appRows") => {
                let rows: Vec<apps::RowJ> = serde_json::from_value(v.get("rows").cloned().unwrap_or(Value::Null)).map_err(|e| e.to_string())?;
                self.apps.apply(rows, v.get("ack").and_then(Value::as_u64).unwrap_or(0));
            }
            Some("raise") => { let _ = self.window.show(); self.window.window().set_minimized(false); }
            // Opens a panel: "settings" | "info" | "" (the chat alone).
            Some("open") => {
                let p = v.get("panel").and_then(Value::as_str).unwrap_or("");
                self.window.set_settings_open(p == "settings");
                if p == "info" { self.window.set_info_open(true); }
            }
            // A message that wasn't sent: its text back in the box, before what was typed since.
            Some("unsent") => {
                let t = v.get("text").and_then(Value::as_str).unwrap_or("");
                let now = self.window.get_draft();
                self.window.set_draft(if now.is_empty() { t.into() } else { format!("{t}\n{now}").into() });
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
    let weak_ui = Rc::downgrade(ui);
    UI_REDRAW.with(|f| *f.borrow_mut() = Some(Box::new(move || { if let Some(u) = weak_ui.upgrade() { u.redraw(); } })));
    apps::wire(w, &ui.apps, out.clone());
    let o = out.clone();
    w.on_set_mode(move |m| o(json!({ "t": "mode", "value": m.as_str() })));
    let o = out.clone();
    w.on_select_app(move |id, link| o(if id.is_empty() { json!({ "t": "selectApp", "id": "" }) } else { json!({ "t": "selectApp", "id": id.as_str(), "link": link.as_str() }) }));
    let o = out.clone();
    w.on_app_act(move |a| o(json!({ "t": "appAct", "action": a.as_str() })));
    let o = out.clone();
    w.on_app_width(move |width| o(json!({ "t": "appWidth", "width": width })));
    let o = out.clone();
    w.on_app_tell(move |t| o(json!({ "t": "appTell", "text": t.trim() })));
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
    w.on_submit_setup(move |roots, at_login, level| o(json!({ "t": "setup", "roots": roots.as_str(), "atLogin": at_login, "level": level.as_str() })));
    let o = out.clone();
    w.on_set_level(move |level| o(json!({ "t": "level", "level": level.as_str() })));
    let o = out.clone();
    w.on_start_daemon(move || o(json!({ "t": "start" })));
    let o = out.clone();
    w.on_set_theme(move |t| o(json!({ "t": "theme", "value": t.as_str() })));
    let o = out.clone();
    w.on_set_show_internal(move |on| o(json!({ "t": "showInternal", "on": on })));
    let o = out.clone();
    w.on_set_lang(move |l| o(json!({ "t": "lang", "value": l.as_str() })));
    let o = out.clone();
    w.on_set_font(move |i, f| o(json!({ "t": "font", "family": if i == 0 { "" } else { f.as_str() } })));
    let o = out.clone();
    w.on_set_font_size(move |n| o(json!({ "t": "fontSize", "size": n })));
    let o = out.clone();
    w.on_attach(move || o(json!({ "t": "attach" })));
    let o = out.clone();
    w.on_unattach(move |i| o(json!({ "t": "unattach", "index": i })));
    let o = out.clone();
    w.on_reply(move |k| o(json!({ "t": "reply", "key": k.as_str() })));
    let o = out.clone();
    w.on_quote(move |k, t| o(json!({ "t": "quote", "key": k.as_str(), "text": t.trim() })));
    let o = out.clone();
    w.on_cancel_reply(move || o(json!({ "t": "cancelReply" })));
    let o = out.clone();
    w.on_jump(move |k| o(json!({ "t": "jump", "key": k.as_str() })));
    let o = out.clone();
    w.on_open_worker(move |n| o(json!({ "t": "openWorker", "name": n.as_str() })));
    let o = out.clone();
    w.on_open_file(move |id| o(json!({ "t": "file", "id": id.as_str() })));
    let o = out.clone();
    w.on_close_worker(move || o(json!({ "t": "closeWorker" })));
    let o = out.clone();
    w.on_layout(move |side, info| o(json!({ "t": "layout", "side": side.round(), "info": info.round() })));
    let o = out.clone();
    w.on_open_desk(move |id| o(json!({ "t": "openDesk", "id": id.as_str() })));
    let o = out.clone();
    w.on_close_desk(move || o(json!({ "t": "closeDesk" })));
    let o = out.clone();
    w.on_desk_act(move |a| o(json!({ "t": "desk", "action": a.as_str() })));
    let u = Rc::downgrade(ui);
    w.on_desk_pointer(move |x, y, b, kind| { if let Some(u) = u.upgrade() { u.with_screen(|s| s.pointer(x, y, (kind != 0 && b >= 0).then_some((b as u8, kind == 1)))); } });
    let u = Rc::downgrade(ui);
    w.on_desk_wheel(move |x, y| { if let Some(u) = u.upgrade() { u.with_screen(|s| s.scroll(x, y)); } });
    let u = Rc::downgrade(ui);
    w.on_desk_key(move |t, down| u.upgrade().and_then(|u| u.with_screen(|s| s.key(&t, down))).unwrap_or(false));
    let u = Rc::downgrade(ui);
    w.on_desk_let_go(move || { if let Some(u) = u.upgrade() { u.with_screen(Screen::let_go); } });
    let u = Rc::downgrade(ui);
    w.on_desk_type(move |t| { if let Some(u) = u.upgrade() { u.with_screen(|s| s.type_text(&t)); } });
    let o = out.clone();
    w.on_dismiss_error(move || o(json!({ "t": "dismissError" })));
    w.on_wrap(|text, anchor, cursor, mark| {
        let (t, a, c) = wrap_selection(&text, anchor.max(0) as usize, cursor.max(0) as usize, &mark);
        Wrapped { text: t.into(), anchor: a as i32, cursor: c as i32 }
    });
    let weak = Rc::downgrade(ui);
    w.on_toggle_tools(move |k| { if let Some(u) = weak.upgrade() { u.toggle_tools(&k); } });
    let weak = w.as_weak();
    w.on_copy_text(move |t| { if let Some(w) = weak.upgrade() { w.invoke_copy_now(t); } });
    // A click in a message's words: on a piece of code, which is copied ("Copied" shows), or on a link, which the app
    // process opens (it decides which addresses may be).
    let (weak, o) = (w.as_weak(), out.clone());
    w.global::<Links>().on_open(move |link| match clicked_code(&link) {
        Some(code) => { if let Some(w) = weak.upgrade() { w.invoke_copy_now(code.into()); w.set_copied_shown(true); } }
        None => o(json!({ "t": "openUrl", "url": link.as_str() })),
    });
}

/// Rows currently in the conversation (tests).
pub fn shown_keys(ui: &Ui) -> Vec<String> { ui.messages.iter().map(|m| m.key.to_string()).collect() }
