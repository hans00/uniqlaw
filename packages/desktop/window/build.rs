fn main() {
    // The app draws its own colours; the std widgets (text boxes, switch) use their dark style to match.
    let config = slint_build::CompilerConfiguration::new().with_style("fluent".into());
    slint_build::compile_with_config("ui/app.slint", config).unwrap();
}
