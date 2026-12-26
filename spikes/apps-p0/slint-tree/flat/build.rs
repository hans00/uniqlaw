// Slint has no recursive components, so the nesting is written out: Level0 holds Level1 holds Level2 ... to
// A2UI_DEPTH (default 12). A container at the last level shows a note instead of its children.
use std::{env, fs, path::PathBuf};

fn main() {
    println!("cargo:rerun-if-env-changed=A2UI_DEPTH");
    println!("cargo:rerun-if-changed=ui/leaf.slint");
    let depth: usize = env::var("A2UI_DEPTH").ok().and_then(|v| v.parse().ok()).unwrap_or(12);
    let mut s = String::from("import { Leaf, Node, Tree } from \"leaf.slint\";\nimport { Palette, ScrollView } from \"std-widgets.slint\";\nexport { Node, Tree }\n");
    // Each level names the next one once. Naming it three times (a layout for each of column, row and card) makes
    // the Slint compiler's time grow threefold with every level: 5 levels 8 s, 8 levels 89 s, 12 never finished
    // (17 minutes and 21 GB when stopped). One GridLayout does all three: where a child goes is an expression.
    for k in (0..=depth).rev() {
        let kids = if k == depth {
            "Text { text: \"(nested too deep to show)\"; color: #e0a040; }".to_string()
        } else {
            format!("for c[at] in n.children: Level{} {{ row: across ? 0 : at; col: across ? at : 0; i: c; }}", k + 1)
        };
        s += &format!(
            r#"component Level{k} inherits VerticalLayout {{
    in property <int> i;
    property <Node> n: Tree.nodes[i];
    property <bool> across: n.kind == "row";
    property <bool> holds: n.kind == "column" || n.kind == "row" || n.kind == "card";
    horizontal-stretch: n.weight;
    alignment: start;
    if holds: Rectangle {{
        background: n.kind == "card" ? #1f2430 : transparent;
        border-radius: 10px;
        GridLayout {{
            padding: n.kind == "card" ? 12px : 0px;
            spacing: 8px;
            {kids}
        }}
    }}
    if !holds: Leaf {{ n: root.n; }}
}}
"#
        );
    }
    s += r#"export component App inherits Window {
    title: "tree-flat";
    background: #12151c;
    preferred-width: 760px;
    preferred-height: 560px;
    init => { Palette.color-scheme = ColorScheme.dark; }
    VerticalLayout { padding: 16px; alignment: start; Level0 { i: 0; } }
}
"#;
    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("tree.slint");
    fs::write(&out, s).unwrap();
    let ui = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("ui");
    let config = slint_build::CompilerConfiguration::new().with_style("fluent".into()).with_include_paths(vec![ui]);
    slint_build::compile_with_config(&out, config).unwrap();
}
