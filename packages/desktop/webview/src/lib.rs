//! The half of `uniqlaw-webview` that needs no window: its arguments, the lines it reads and writes, and the check
//! that keeps a page inside its own folder (docs/design/apps.md §4.4). The same rules as the shared bridge's
//! `insideFolder` and `folderOf` (packages/console/src/app/apps-bridge.ts), which the phone app uses.
use serde_json::{json, Value};

/// The longest message of a page that is passed on (the rest is dropped: a page cannot flood the app).
pub const MESSAGE_MAX: usize = 1024 * 1024;

#[derive(Debug, PartialEq)]
pub struct Args { pub url: String, pub title: String, pub width: i32, pub height: i32 }

/// `uniqlaw-webview <url> [--title …] [--width … --height …]`. Only an http(s) address of a file in a folder.
pub fn parse_args(args: &[String]) -> Result<Args, String> {
    let usage = "usage: uniqlaw-webview <url> [--title TEXT] [--width N] [--height N]";
    let mut out = Args { url: String::new(), title: "App".into(), width: 480, height: 680 };
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let mut value = || { i += 1; args.get(i).cloned().ok_or_else(|| format!("{a} needs a value\n{usage}")) };
        match a {
            "--title" => out.title = value()?,
            "--width" => out.width = size(&value()?)?,
            "--height" => out.height = size(&value()?)?,
            _ if a.starts_with("--") => return Err(format!("unknown option {a}\n{usage}")),
            _ if out.url.is_empty() => out.url = a.to_string(),
            _ => return Err(usage.into()),
        }
        i += 1;
    }
    if !(out.url.starts_with("http://") || out.url.starts_with("https://")) || folder_of(&out.url).len() <= out.url.find("://").unwrap_or(0) + 3 { return Err(usage.into()); }
    Ok(out)
}
fn size(s: &str) -> Result<i32, String> { s.parse::<i32>().ok().filter(|n| (120..=8192).contains(n)).ok_or_else(|| format!("not a size: {s}")) }

/// The folder of a view address: up to the last slash before any `?` or `#`.
pub fn folder_of(url: &str) -> &str {
    let path = &url[..url.find(['?', '#']).unwrap_or(url.len())];
    &url[..path.rfind('/').map_or(0, |i| i + 1)]
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = b.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok())?;
            out.push(hex);
            i += 3;
        } else { out.push(b[i]); i += 1; }
    }
    String::from_utf8(out).ok()
}

/// Whether the page may go to this address: only inside its own folder, with no way up and out however written.
pub fn inside_folder(url: &str, folder: &str) -> bool {
    if url == "about:blank" || url == "about:srcdoc" { return true; }
    if !folder.ends_with('/') || !url.starts_with(folder) { return false; }
    let rest = &url[folder.len()..];
    let rest = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    let lower = rest.to_ascii_lowercase();
    if lower.contains("%2f") || lower.contains("%5c") { return false; }
    match percent_decode(rest) { Some(path) => !path.split(['/', '\\']).any(|p| p == ".."), None => false }
}

/// A line from the desktop app.
#[derive(Debug, PartialEq)]
pub enum In {
    /// The first line: the script run before the page's own (the shim that carries the bridge).
    Init(String),
    /// A bridge message for the page.
    Deliver(Value),
    Reload, Title(String), Raise, Close,
}
pub fn parse_line(line: &str) -> Option<In> {
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    match v.get("t")?.as_str()? {
        "init" => Some(In::Init(v.get("script")?.as_str()?.to_string())),
        "deliver" => Some(In::Deliver(v.get("data")?.clone())),
        "reload" => Some(In::Reload),
        "title" => Some(In::Title(v.get("text")?.as_str()?.to_string())),
        "raise" => Some(In::Raise),
        "close" => Some(In::Close),
        _ => None,
    }
}

/// What is evaluated in the page to hand it a bridge message. JSON is a JavaScript expression.
pub fn deliver_script(data: &Value) -> String { format!("window.__uniqlawDeliver && window.__uniqlawDeliver({data})") }

pub fn ready() -> String { json!({ "t": "ready" }).to_string() }
pub fn closed() -> String { json!({ "t": "closed" }).to_string() }
pub fn refused(url: &str) -> String { json!({ "t": "refused", "url": url }).to_string() }
/// What the page posted (JSON as text, from the shim): passed on when it is JSON and not too long.
pub fn message(body: &str) -> Option<String> {
    if body.len() > MESSAGE_MAX { return None; }
    let data: Value = serde_json::from_str(body).ok()?;
    Some(json!({ "t": "message", "data": data }).to_string())
}
