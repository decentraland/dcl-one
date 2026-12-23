use std::process::Command;

/// The signing panel's script under node (scripts/sign-flow.test.mjs): a
/// page that cannot show the wallet in its bar still signs.
#[test]
fn the_signing_panel_signs_without_the_bar_remembering_the_wallet() {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("skipping: node is not on PATH");
        return;
    }
    let output = Command::new("node")
        .args(["--test", "scripts/sign-flow.test.mjs"])
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .output()
        .expect("run the signing panel tests");
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
