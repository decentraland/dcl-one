// Shared by visuals and scene_material so model and imposter bindings agree.
fn main() {
    println!("cargo::rerun-if-changed=../ranked_landscape.rs");
    println!("cargo::rustc-check-cfg=cfg(ranked_landscape)");
    if std::env::var_os("CARGO_FEATURE_RANKED_LANDSCAPE").is_some()
        && std::env::var("CARGO_CFG_TARGET_ARCH").unwrap() != "wasm32"
    {
        println!("cargo::rustc-cfg=ranked_landscape");
    }
}
