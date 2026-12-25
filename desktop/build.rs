use std::collections::HashMap;
use std::path::PathBuf;

fn main() {
    let ui = PathBuf::from(
        std::env::var_os("DEP_TOOLS_FRONTEND_SLINT_UI")
            .expect("DEP_TOOLS_FRONTEND_SLINT_UI set by tools-frontend-slint"),
    );
    let config = slint_build::CompilerConfiguration::new()
        .with_library_paths(HashMap::from([("jethaforge".to_string(), ui)]));
    slint_build::compile_with_config("ui/app.slint", config)
        .expect("compile ui/app.slint");
}
