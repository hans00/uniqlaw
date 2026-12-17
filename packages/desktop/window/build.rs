fn main() {
    // The app draws its own colours; the std widgets (text boxes, switch) use their dark style to match.
    // Translations (gettext .po, translations/<lang>/LC_MESSAGES/uniqlaw-window.po) are compiled in.
    let config = slint_build::CompilerConfiguration::new().with_style("fluent".into()).with_bundled_translations("translations")
        // Strings are translated alike wherever they appear (no per-component context in the .po files).
        .with_default_translation_context(slint_build::DefaultTranslationContext::None);
    slint_build::compile_with_config("ui/app.slint", config).unwrap();
}
