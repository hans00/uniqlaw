use serde_json::{json, Value};
use uniqlaw_webview::*;

fn args(a: &[&str]) -> Result<Args, String> { parse_args(&a.iter().map(|s| s.to_string()).collect::<Vec<_>>()) }

#[test]
fn arguments() {
    let u = "http://127.0.0.1:4100/api/node/apps/view/_/demo/abcdefghijklmnop/index.html";
    assert_eq!(args(&[u]).unwrap(), Args { url: u.into(), title: "App".into(), width: 480, height: 680 });
    assert_eq!(args(&[u, "--title", "客廳", "--width", "900", "--height", "700"]).unwrap(), Args { url: u.into(), title: "客廳".into(), width: 900, height: 700 });
    assert_eq!(args(&["--title", "--x", u]).unwrap().title, "--x");
    for bad in [&[][..], &["file:///etc/passwd"], &["javascript:alert(1)"], &["http://"], &["http://host"], &[u, u], &[u, "--width"], &[u, "--width", "9"], &[u, "--width", "x"], &[u, "--devtools"]] {
        assert!(args(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn the_folder_of_an_address() {
    assert_eq!(folder_of("http://h:1/a/b/index.html"), "http://h:1/a/b/");
    assert_eq!(folder_of("http://h:1/a/b/"), "http://h:1/a/b/");
    assert_eq!(folder_of("http://h:1/a/b/index.html?x=/y#/z"), "http://h:1/a/b/");
    assert_eq!(folder_of("nothing"), "");
}

#[test]
fn a_page_stays_in_its_folder() {
    let f = "http://127.0.0.1:4100/api/node/apps/view/_/demo/abcdefghijklmnop/";
    for ok in ["index.html", "", "a/b.html?x=1#y", "a%20b.html", "x.html?next=../../secret", "about:blank"] {
        let url = if ok.starts_with("about:") { ok.to_string() } else { format!("{f}{ok}") };
        assert!(inside_folder(&url, f), "{url}");
    }
    for out in ["http://127.0.0.1:4100/api/node/apps", "http://127.0.0.1:4100/api/node/apps/view/_/demo/abcdefghijklmnopX/index.html", "http://127.0.0.1:41000/api/node/apps/view/_/demo/abcdefghijklmnop/",
        "https://127.0.0.1:4100/api/node/apps/view/_/demo/abcdefghijklmnop/index.html", "https://example.com/", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "about:config"] {
        assert!(!inside_folder(out, f), "{out}");
    }
    for up in ["../x", "a/../../x", "%2e%2e/x", "a/%2E%2E/x", "..%2fx", "a%5c..%5cx", "..\\x", "%zz", "%ff%fe"] {
        assert!(!inside_folder(&format!("{f}{up}"), f), "{up}");
    }
    // A folder that is not one lets nothing in.
    assert!(!inside_folder("http://h/a/b", "http://h/a"));
}

#[test]
fn lines_in() {
    assert_eq!(parse_line(r#"{"t":"init","script":"(() => {})()"}"#), Some(In::Init("(() => {})()".into())));
    assert_eq!(parse_line(r#" {"t":"deliver","data":{"jsonrpc":"2.0","id":1,"result":{}}} "#), Some(In::Deliver(json!({ "jsonrpc": "2.0", "id": 1, "result": {} }))));
    assert_eq!(parse_line(r#"{"t":"reload"}"#), Some(In::Reload));
    assert_eq!(parse_line(r#"{"t":"title","text":"客廳"}"#), Some(In::Title("客廳".into())));
    assert_eq!(parse_line(r#"{"t":"raise"}"#), Some(In::Raise));
    assert_eq!(parse_line(r#"{"t":"close"}"#), Some(In::Close));
    for bad in ["", "close", "{}", r#"{"t":"eval","script":"1"}"#, r#"{"t":"title"}"#, r#"{"t":"deliver"}"#, r#"{"t":"init","script":1}"#, r#"{"t":1}"#, "[1]"] { assert_eq!(parse_line(bad), None, "{bad}"); }
}

#[test]
fn lines_out() {
    let parsed = |line: String| -> Value { assert!(!line.contains('\n'), "one line: {line}"); serde_json::from_str(&line).unwrap() };
    assert_eq!(parsed(ready()), json!({ "t": "ready" }));
    assert_eq!(parsed(closed()), json!({ "t": "closed" }));
    // One line each, whatever the page wrote or wherever it tried to go.
    assert_eq!(parsed(refused("http://x/\"y\n")), json!({ "t": "refused", "url": "http://x/\"y\n" }));
    assert_eq!(parsed(message(r#"{"jsonrpc":"2.0","method":"ping"}"#).unwrap()), json!({ "t": "message", "data": { "jsonrpc": "2.0", "method": "ping" } }));
    assert_eq!(parsed(message("{\"a\":\"line\\nbreak\"}").unwrap()), json!({ "t": "message", "data": { "a": "line\nbreak" } }));
    assert_eq!(message("not json"), None);
    assert_eq!(message(&format!("\"{}\"", "x".repeat(MESSAGE_MAX))), None);
}

#[test]
fn what_is_evaluated_to_deliver() {
    let s = deliver_script(&json!({ "text": "a'b\"c</script>\u{2028}" }));
    assert!(s.starts_with("window.__uniqlawDeliver && window.__uniqlawDeliver({"));
    assert!(s.ends_with("})"));
    assert!(!s.contains('\n'));
}
