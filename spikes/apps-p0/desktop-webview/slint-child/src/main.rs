//! `slint-child <url>`: a Slint window (winit) with a WebKitGTK view made its child (wry's `build_as_child`).
//! wry documents this as X11 only; on Wayland it is expected to fail, and what it says is printed.
slint::include_modules!();
use slint::winit_030::WinitWindowAccessor;
use slint::ComponentHandle;
use std::io::Write;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::{Rect, WebViewBuilder};

fn say(v: serde_json::Value) { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{v}"); let _ = o.flush(); }

fn main() {
    let url = std::env::args().nth(1).expect("usage: slint-child <url>");
    slint::BackendSelector::new().backend_name("winit".into()).select().unwrap();
    let app = App::new().unwrap();
    app.show().unwrap();
    let weak = app.as_weak();
    let holder: std::rc::Rc<std::cell::RefCell<Option<wry::WebView>>> = Default::default();
    let kept = holder.clone();
    // Once the event loop runs, the native window is there.
    slint::Timer::single_shot(std::time::Duration::from_millis(300), move || {
        let app = weak.unwrap();
        let bounds = Rect {
            position: LogicalPosition::new(app.get_hole_x() as f64, app.get_hole_y() as f64).into(),
            size: LogicalSize::new(app.get_hole_width() as f64, app.get_hole_height() as f64).into(),
        };
        let made = app.window().with_winit_window(|w| {
            use slint::winit_030::winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
            let kind = match w.window_handle().map(|h| h.as_raw()) { Ok(RawWindowHandle::Xlib(_)) | Ok(RawWindowHandle::Xcb(_)) => "x11", Ok(RawWindowHandle::Wayland(_)) => "wayland", _ => "other" };
            // wry's Linux side is GTK: it has to be started, and its loop turned by hand (below).
            let result = gtk::init().map_err(|e| e.to_string()).and_then(|_| {
                WebViewBuilder::new().with_url(&url).with_bounds(bounds)
                    .with_ipc_handler(|request| say(serde_json::json!({ "t": "ipc", "body": request.body() })))
                    .with_initialization_script("window.addEventListener('DOMContentLoaded', () => window.ipc.postMessage('loaded ' + document.title));")
                    .build_as_child(w).map_err(|e| e.to_string())
            });
            (kind, result)
        });
        match made {
            Some((kind, Ok(view))) => { say(serde_json::json!({ "t": "child", "window": kind, "ok": true })); app.set_status(format!("child web view on {kind}").into()); *kept.borrow_mut() = Some(view); }
            Some((kind, Err(e))) => { say(serde_json::json!({ "t": "child", "window": kind, "ok": false, "error": e })); app.set_status(format!("no child web view on {kind}: {e}").into()); }
            None => say(serde_json::json!({ "t": "child", "ok": false, "error": "no winit window" })),
        }
    });
    // GTK's loop, turned from Slint's.
    let pump = slint::Timer::default();
    pump.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(8), || { if gtk::is_initialized() { while gtk::events_pending() { gtk::main_iteration_do(false); } } });
    // The hole moves with the window's layout: the child follows.
    let (weak, follow) = (app.as_weak(), holder.clone());
    let resize = slint::Timer::default();
    resize.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(100), move || {
        let Some(app) = weak.upgrade() else { return };
        if let Some(view) = follow.borrow().as_ref() {
            let _ = view.set_bounds(Rect {
                position: LogicalPosition::new(app.get_hole_x() as f64, app.get_hole_y() as f64).into(),
                size: LogicalSize::new(app.get_hole_width() as f64, app.get_hole_height() as f64).into(),
            });
        }
    });
    app.run().unwrap();
}
