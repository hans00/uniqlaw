//! `app-webview <url> [title]`: the page in a GTK window with a WebKitGTK view put into a GTK container (wry's
//! `build_gtk`, the one way wry has that works on Wayland as well as X11).
//!
//! The desktop app's process talks to it the way it talks to uniqlaw-window. stdout: {"t":"ready"}, then
//! {"t":"rpc","message":…} for each bridge message of the page, {"t":"navigate","url":…} for a navigation that was
//! refused, {"t":"closed"}. stdin: {"t":"rpc","message":…} to deliver to the page, {"t":"close"}.
use gtk::prelude::*;
use std::io::{BufRead, Write};
use wry::{WebViewBuilder, WebViewBuilderExtUnix};

/// The page is the window's top document, so the official App's `window.parent.postMessage` is `window.postMessage`:
/// that goes to this process, and what this process delivers arrives as a message from "the parent".
const SHIM: &str = r#"(() => {
  if (window.top !== window || !window.ipc) return;
  const native = window.ipc;
  window.postMessage = (message) => { native.postMessage(JSON.stringify(message)); };
  window.__uniqlawDeliver = (message) => { window.dispatchEvent(new MessageEvent("message", { data: message, source: window, origin: location.origin })); };
})();"#;

fn say(v: serde_json::Value) { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{v}"); let _ = o.flush(); }

fn main() {
    let url = std::env::args().nth(1).expect("usage: app-webview <url> [title]");
    let title = std::env::args().nth(2).unwrap_or_else(|| "App".into());
    let started = std::time::Instant::now();
    gtk::init().expect("GTK");
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(&title);
    window.set_default_size(480, 640);
    let holder = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&holder);
    // Only the app's own folder: the address up to its last slash.
    let folder = url[..=url.rfind('/').unwrap_or(url.len() - 1)].to_string();
    let webview = WebViewBuilder::new()
        .with_url(&url)
        .with_initialization_script(SHIM)
        .with_ipc_handler(|request| {
            if let Ok(message) = serde_json::from_str::<serde_json::Value>(request.body()) { say(serde_json::json!({ "t": "rpc", "message": message })); }
        })
        .with_navigation_handler(move |to| {
            let ok = to.starts_with(&folder) || to == "about:blank";
            if !ok { say(serde_json::json!({ "t": "navigate", "url": to })); }
            ok
        })
        .with_new_window_req_handler(|to, _| { say(serde_json::json!({ "t": "navigate", "url": to })); wry::NewWindowResponse::Deny })
        .with_incognito(true)
        .build_gtk(&holder)
        .expect("the web view");
    window.show_all();
    window.connect_delete_event(|_, _| { say(serde_json::json!({ "t": "closed" })); gtk::main_quit(); gtk::glib::Propagation::Proceed });
    say(serde_json::json!({ "t": "ready", "ms": started.elapsed().as_secs_f64() * 1000., "backend": if gtk::gdk::Display::default().map(|d| d.type_().name().contains("Wayland")).unwrap_or(false) { "wayland" } else { "x11" } }));

    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || { for line in std::io::stdin().lock().lines().map_while(Result::ok) { if tx.send(line).is_err() { break; } } let _ = tx.send("{\"t\":\"close\"}".into()); });
    gtk::glib::timeout_add_local(std::time::Duration::from_millis(8), move || {
        while let Ok(line) = rx.try_recv() {
            let Ok(v) = serde_json::from_str::<serde_json::Value>(&line) else { continue };
            match v["t"].as_str() {
                Some("rpc") => { let _ = webview.evaluate_script(&format!("window.__uniqlawDeliver && window.__uniqlawDeliver({})", v["message"])); }
                Some("eval") => { let _ = webview.evaluate_script(v["script"].as_str().unwrap_or("")); }
                Some("close") => { gtk::main_quit(); return gtk::glib::ControlFlow::Break; }
                _ => {}
            }
        }
        gtk::glib::ControlFlow::Continue
    });
    gtk::main();
}
