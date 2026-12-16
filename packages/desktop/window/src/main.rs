// `uniqlaw-window`: the desktop app's window, started by the app process (src/window.ts) with pipes on stdin and
// stdout (see lib.rs). It exits when the window is closed or stdin ends.
use std::io::{BufRead, Write};
use std::rc::Rc;
use uniqlaw_window::{wire, AppWindow, Ui};
use slint::ComponentHandle;

fn main() {
    // The taskbar finds the app's icon and name by this id: the desktop entry's name (uniqlaw-desktop.desktop).
    let _ = slint::BackendSelector::new().with_winit_window_attributes_hook(|a| {
        use slint::winit_030::winit::platform::{wayland::WindowAttributesExtWayland, x11::WindowAttributesExtX11};
        let a = WindowAttributesExtWayland::with_name(a, "uniqlaw-desktop", "uniqlaw-desktop");
        WindowAttributesExtX11::with_name(a, "uniqlaw-desktop", "uniqlaw-desktop")
    }).select();
    let window = AppWindow::new().expect("the window");
    let ui = Ui::new(window);
    wire(&ui, Rc::new(|v| {
        let mut out = std::io::stdout().lock();
        let _ = writeln!(out, "{v}");
        let _ = out.flush();
    }));
    let weak = ui.window.as_weak();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() { continue; }
            let w = weak.clone();
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(win) = w.upgrade() { UI.with(|u| if let Some(ui) = u.borrow().as_ref() { if let Err(e) = ui.command(&line) { eprintln!("uniqlaw-window: {e}"); } }); let _ = win; }
            });
        }
        // The app process is gone: so is the window.
        let _ = slint::invoke_from_event_loop(|| { let _ = slint::quit_event_loop(); });
    });
    UI.with(|u| *u.borrow_mut() = Some(ui.clone()));
    ui.window.run().expect("the event loop");
}

thread_local! {
    static UI: std::cell::RefCell<Option<Rc<Ui>>> = const { std::cell::RefCell::new(None) };
}
