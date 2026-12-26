use slint::ComponentHandle;
use std::io::{BufRead, Write};
use tree_flat::{build, wire};

fn main() {
    let started = std::time::Instant::now();
    let ui = build(|line| { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{line}"); let _ = o.flush(); });
    let weak = ui.app.as_weak();
    let ui = std::rc::Rc::new(ui);
    // A screen given as a file is shown at once (for a look and a time); stdin carries the rest.
    if let Some(file) = std::env::args().nth(1) {
        let root = std::fs::read_to_string(file).unwrap();
        wire(&ui, &format!("{{\"t\":\"tree\",\"root\":{root}}}"));
        println!("{}", serde_json::json!({ "t": "ready", "ms": started.elapsed().as_secs_f64() * 1000., "nodes": slint::Model::row_count(&*ui.nodes) }));
    }
    let shared = ui.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = weak.upgrade_in_event_loop(move |_| LINES.with(|l| l.borrow_mut().push(line)));
        }
    });
    // Lines are taken in the event loop's own thread.
    let timer = slint::Timer::default();
    timer.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(16), move || {
        for line in LINES.with(|l| std::mem::take(&mut *l.borrow_mut())) { wire(&shared, &line); }
    });
    ui.app.run().unwrap();
}

thread_local! { static LINES: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) }; }
