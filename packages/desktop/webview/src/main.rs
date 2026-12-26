//! `uniqlaw-webview <url> [--title …] [--width … --height …]`: an HTML app of the main agent in a GTK window of
//! its own, with a WebKitGTK view (wry's `build_gtk`, the way that works on Wayland as well as X11). Run by the
//! desktop app (packages/desktop/src/app-webview.ts), which talks to it as it talks to uniqlaw-window: one JSON
//! object per line.
//!
//!   stdin   {"t":"init","script":…}   first, before anything shows: run before the page's own scripts
//!           {"t":"deliver","data":…}  a bridge message for the page
//!           {"t":"reload"} {"t":"title","text":…} {"t":"raise"} {"t":"close"}
//!   stdout  {"t":"ready"}  {"t":"message","data":…} (what the page posted)
//!           {"t":"refused","url":…} (the page tried to leave its folder, open a window or download)  {"t":"closed"}
//!
//! The page may only be inside the folder of <url>; it gets no new windows, no downloads and no developer tools.
//! When stdin closes (the desktop app is gone), so does the window.
use gtk::prelude::*;
use std::io::{BufRead, Write};
use uniqlaw_webview::{closed, deliver_script, folder_of, inside_folder, message, parse_args, parse_line, ready, refused, In};
use wry::{WebViewBuilder, WebViewBuilderExtUnix};

fn say(line: String) { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{line}"); let _ = o.flush(); }

fn main() {
    let args = match parse_args(&std::env::args().skip(1).collect::<Vec<_>>()) { Ok(a) => a, Err(e) => { eprintln!("{e}"); std::process::exit(2); } };
    // The first line carries the script; nothing shows before it, and without it there is nothing to show.
    let mut first = String::new();
    let script = match std::io::stdin().lock().read_line(&mut first).ok().and_then(|_| parse_line(&first)) {
        Some(In::Init(s)) => s,
        _ => { eprintln!("uniqlaw-webview: the first line must be {{\"t\":\"init\",\"script\":…}}"); std::process::exit(2); }
    };
    // The desktop app's own name: the desktop shows this window under the app's icon.
    gtk::glib::set_prgname(Some("uniqlaw-desktop"));
    if gtk::init().is_err() { eprintln!("uniqlaw-webview: no display"); std::process::exit(3); }
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_title(&args.title);
    window.set_default_size(args.width, args.height);
    let holder = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&holder);
    let folder = folder_of(&args.url).to_string();
    let built = WebViewBuilder::new()
        .with_url(&args.url)
        .with_initialization_script(&script)
        .with_ipc_handler(|request| { if let Some(line) = message(request.body()) { say(line); } })
        .with_navigation_handler(move |to| {
            let ok = inside_folder(&to, &folder);
            if !ok { say(refused(&to)); }
            ok
        })
        .with_new_window_req_handler(|to, _| { say(refused(&to)); wry::NewWindowResponse::Deny })
        .with_download_started_handler(|to, _| { say(refused(&to)); false })
        .with_devtools(false)
        .with_incognito(true)
        .build_gtk(&holder);
    let webview = match built { Ok(w) => w, Err(e) => { eprintln!("uniqlaw-webview: {e}"); std::process::exit(3); } };
    window.show_all();
    window.connect_delete_event(|_, _| { say(closed()); gtk::main_quit(); gtk::glib::Propagation::Proceed });
    say(ready());

    let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) { if tx.send(Some(line)).is_err() { return; } }
        let _ = tx.send(None);
    });
    let url = args.url;
    gtk::glib::timeout_add_local(std::time::Duration::from_millis(8), move || {
        while let Ok(line) = rx.try_recv() {
            let Some(line) = line else { gtk::main_quit(); return gtk::glib::ControlFlow::Break };
            match parse_line(&line) {
                Some(In::Deliver(data)) => { let _ = webview.evaluate_script(&deliver_script(&data)); }
                Some(In::Reload) => { let _ = webview.load_url(&url); }
                Some(In::Title(text)) => window.set_title(&text),
                Some(In::Raise) => window.present(),
                Some(In::Close) => { gtk::main_quit(); return gtk::glib::ControlFlow::Break; }
                Some(In::Init(_)) | None => {}
            }
        }
        gtk::glib::ControlFlow::Continue
    });
    gtk::main();
}
