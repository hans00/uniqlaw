//! `ime-check [keys]`: is text from an input method wired through to a page in the same kind of window as
//! `app-webview` (GTK window + wry `build_gtk` + WebKitGTK)? Nobody types; three things are looked at and printed
//! as one line of JSON:
//!
//! 1. `context`: the web view has an input-method context, and of which type (WebKitGTK's own one wraps GTK's
//!    GtkIMMulticontext, the thing that loads ibus / fcitx / the Wayland text-input module).
//! 2. `commit`: the context's `committed` signal, emitted here with "電" exactly as an input-method module emits
//!    it when the person picks a candidate, reaches the page's focused <input>.
//! 3. `keys` (when `keys` is given): key events handed to GTK as the display would hand them (GdkEventKey through
//!    gtk_main_do_event), with GTK_IM_MODULE set to one of GTK's own table-based modules (cyrillic_translit:
//!    z, h -> "ж"), come out of the module as a composition in the page: compositionstart / compositionupdate /
//!    compositionend and the text. That is the path key event -> GTK input-method module -> WebKit -> page, with
//!    a real module in it. (Keys sent through the X server itself, XTest, did not arrive on a display with no
//!    window manager, so the events are made one step later.)
//!
//! `module`: which module GTK itself picks in this session for a plain GtkIMMulticontext.
use gtk::prelude::*;
use std::cell::RefCell;
use std::rc::Rc;
use webkit2gtk::WebViewExt;
use wry::{WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};

const PAGE: &str = r#"<!doctype html><meta charset="utf-8"><title>ime</title><input id="t" autofocus><script>
const t = document.getElementById("t"), say = (o) => window.ipc.postMessage(JSON.stringify(o));
for (const n of ["keydown", "compositionstart", "compositionupdate", "compositionend", "input"])
  t.addEventListener(n, (e) => say({ ev: n, key: e.key ?? null, data: e.data ?? null, inputType: e.inputType ?? null, composing: e.isComposing ?? null, value: t.value }));
t.focus(); say({ ev: "ready", focused: document.activeElement === t });
</script>"#;

/// One key event, as GDK would make it from the display's.
fn key(window: &gtk::gdk::Window, keyval: u32, press: bool) {
    use gtk::gdk::ffi as gdk_sys;
    use gtk::glib::translate::ToGlibPtr;
    unsafe {
        let event = gdk_sys::gdk_event_new(if press { gdk_sys::GDK_KEY_PRESS } else { gdk_sys::GDK_KEY_RELEASE });
        let k = event as *mut gdk_sys::GdkEventKey;
        (*k).window = gtk::glib::gobject_ffi::g_object_ref(ToGlibPtr::<*mut gdk_sys::GdkWindow>::to_glib_none(window).0 as *mut gtk::glib::gobject_ffi::GObject) as *mut gdk_sys::GdkWindow;
        (*k).send_event = 1;
        (*k).keyval = keyval;
        let mut keys = std::ptr::null_mut();
        let mut n = 0;
        if gdk_sys::gdk_keymap_get_entries_for_keyval(gdk_sys::gdk_keymap_get_for_display(gdk_sys::gdk_window_get_display(ToGlibPtr::<*mut gdk_sys::GdkWindow>::to_glib_none(window).0)), keyval, &mut keys, &mut n) != 0 && n > 0 {
            (*k).hardware_keycode = (*keys).keycode as u16;
            gtk::glib::ffi::g_free(keys as *mut _);
        }
        if let Some(keyboard) = window.display().default_seat().and_then(|s| s.keyboard()) { gdk_sys::gdk_event_set_device(event, keyboard.to_glib_none().0); }
        gtk_sys::gtk_main_do_event(event);
        gdk_sys::gdk_event_free(event);
    }
}

fn main() {
    let keys = std::env::args().nth(1).unwrap_or_default();
    gtk::init().expect("GTK");
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_default_size(480, 320);
    let holder = gtk::Box::new(gtk::Orientation::Vertical, 0);
    window.add(&holder);
    let events: Rc<RefCell<Vec<serde_json::Value>>> = Default::default();
    let seen = events.clone();
    let view = WebViewBuilder::new().with_html(PAGE)
        .with_ipc_handler(move |request| { if let Ok(v) = serde_json::from_str::<serde_json::Value>(request.body()) { seen.borrow_mut().push(v); } })
        .build_gtk(&holder).expect("the web view");
    window.show_all();
    let web = view.webview();
    let x11 = !gtk::gdk::Display::default().map(|d| d.type_().name().contains("Wayland")).unwrap_or(false);

    let out = Rc::new(RefCell::new(serde_json::json!({ "backend": if x11 { "x11" } else { "wayland" }, "GTK_IM_MODULE": std::env::var("GTK_IM_MODULE").ok() })));
    let step = Rc::new(std::cell::Cell::new(0u32));
    let mark = Rc::new(std::cell::Cell::new(0usize));
    gtk::glib::timeout_add_local(std::time::Duration::from_millis(400), move || {
        let n = step.get();
        step.set(n + 1);
        match n {
            0 | 1 => {}                                    // the page loads
            2 => {
                // With no window manager on the test display nothing gives the window the keyboard: take it.
                window.present();
                if let Some(w) = window.window() { w.focus(0); }
                web.grab_focus();
                let context = web.input_method_context();
                out.borrow_mut()["context"] = serde_json::json!(context.as_ref().map(|c| c.type_().name().to_string()));
                let probe = gtk::IMMulticontext::new();
                probe.set_client_window(window.window().as_ref());
                probe.focus_in();
                out.borrow_mut()["module"] = serde_json::json!(probe.context_id().map(|s| s.to_string()));
                out.borrow_mut()["page_ready"] = serde_json::json!(events.borrow().iter().find(|e| e["ev"] == "ready").cloned());
            }
            3 => {
                mark.set(events.borrow().len());
                if let Some(context) = web.input_method_context() { context.emit_by_name::<()>("committed", &[&"電"]); }
            }
            4 => {
                out.borrow_mut()["commit"] = serde_json::json!(events.borrow()[mark.get()..].to_vec());
                mark.set(events.borrow().len());
                if let Some(target) = web.window() { for ch in keys.chars() { key(&target, ch as u32, true); key(&target, ch as u32, false); } }
                out.borrow_mut()["window_has_focus"] = serde_json::json!([window.has_toplevel_focus(), web.has_focus()]);
            }
            5 => {}
            _ => {
                if !keys.is_empty() { out.borrow_mut()["keys"] = serde_json::json!({ "sent": keys, "events": events.borrow()[mark.get()..].to_vec() }); }
                println!("{}", out.borrow());
                gtk::main_quit();
                return gtk::glib::ControlFlow::Break;
            }
        }
        gtk::glib::ControlFlow::Continue
    });
    gtk::main();
}
