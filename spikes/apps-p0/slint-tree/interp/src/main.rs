use slint::ComponentHandle;
use std::io::{BufRead, Write};
use tree_interp::{build, recursion, set, write, In};

fn main() {
    let arg = std::env::args().nth(1).unwrap_or_default();
    if arg == "--check-recursion" {
        match recursion() { Ok(()) => println!("recursive components compile"), Err(e) => println!("recursive components do not compile:\n{e}") }
        return;
    }
    if arg == "--nest" {
        // Columns nested N deep around one text: compiled and made, not shown.
        let n: usize = std::env::args().nth(2).and_then(|v| v.parse().ok()).unwrap_or(100);
        let mut root = In { id: "leaf".into(), kind: "text".into(), text: "bottom".into(), ..Default::default() };
        for d in (0..n).rev() { root = In { id: format!("c{d}"), kind: "column".into(), children: vec![root], ..Default::default() }; }
        let ui = build(&root, |_| {}).unwrap_or_else(|e| panic!("{e}"));
        println!("{n} levels: compiled and made in {:.0} ms", ui.compile_ms);
        return;
    }
    let root: In = serde_json::from_str(&std::fs::read_to_string(&arg).expect("a screen file")).unwrap();
    if std::env::args().nth(2).as_deref() == Some("--print") { print!("{}", write(&root).source); return; }
    let ui = build(&root, |line| { let mut o = std::io::stdout().lock(); let _ = writeln!(o, "{line}"); let _ = o.flush(); }).unwrap_or_else(|e| panic!("{e}"));
    println!("{}", serde_json::json!({ "t": "ready", "ms": ui.compile_ms, "nodes": ui.props.len() }));
    let weak = ui.app.as_weak();
    let ui = std::rc::Rc::new(ui);
    let shared = ui.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = weak.upgrade_in_event_loop(move |_| LINES.with(|l| l.borrow_mut().push(line)));
        }
    });
    let timer = slint::Timer::default();
    timer.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(16), move || {
        for line in LINES.with(|l| std::mem::take(&mut *l.borrow_mut())) { set(&shared, &line); }
    });
    ui.app.run().unwrap();
}

thread_local! { static LINES: std::cell::RefCell<Vec<String>> = const { std::cell::RefCell::new(Vec::new()) }; }
